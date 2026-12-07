import { invoke } from '@tauri-apps/api/core';
import type { ThemeId } from '@/core/models';
import { extractReportTitle, markdownToImPlainText } from '@/core/markdown/imFormatter';
import { isTauriRuntime } from '@/services/platform';

export async function copyAsImPlainText(
  markdown: string,
): Promise<{ plainText: string; charCount: number }> {
  const plainText = markdownToImPlainText(markdown);
  if (!plainText) {
    throw new Error('当前文档内容为空');
  }
  await navigator.clipboard.writeText(plainText);
  return { plainText, charCount: plainText.length };
}

export async function copyAsRichDocument(
  markdown: string,
  renderedHtml: string,
): Promise<void> {
  const plainText = markdownToImPlainText(markdown);
  const cleanHtml = renderedHtml.trim();
  if (
    cleanHtml &&
    typeof ClipboardItem !== 'undefined' &&
    navigator.clipboard &&
    'write' in navigator.clipboard
  ) {
    const styledHtml = `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#1f2329;">${cleanHtml}</div>`;
    const item = new ClipboardItem({
      'text/html': new Blob([styledHtml], { type: 'text/html' }),
      'text/plain': new Blob([plainText || markdown], { type: 'text/plain' }),
    });
    await navigator.clipboard.write([item]);
    return;
  }
  await navigator.clipboard.writeText(plainText || markdown);
}

export async function exportDocumentAsPdf(
  ensureWysiwygReady: () => Promise<void>,
): Promise<void> {
  await ensureWysiwygReady();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setTimeout(resolve, 120);
      });
    });
  });
  window.print();
}

interface CardPalette {
  outerBg: string;
  cardBg: string;
  textPrimary: string;
  textMuted: string;
  border: string;
  codeBg: string;
  accent: string;
}

function resolveCardPalette(theme: ThemeId): CardPalette {
  if (theme === 'warm-sepia') {
    return {
      outerBg: '#efe7d6',
      cardBg: '#faf5eb',
      textPrimary: '#2c2620',
      textMuted: '#7a6f63',
      border: '#e6dec8',
      codeBg: '#efe7d6',
      accent: '#b45309',
    };
  }
  if (
    theme === 'night-slate' ||
    (theme === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  ) {
    return {
      outerBg: '#0f1319',
      cardBg: '#1a1d24',
      textPrimary: '#d8dee9',
      textMuted: '#8892a4',
      border: '#2a303c',
      codeBg: '#232834',
      accent: '#60a5fa',
    };
  }
  return {
    outerBg: '#eef2f6',
    cardBg: '#ffffff',
    textPrimary: '#1f2329',
    textMuted: '#646a73',
    border: '#e5e7eb',
    codeBg: '#f3f4f6',
    accent: '#2563eb',
  };
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fallbackMarkdownToBasicHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let inList = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
      continue;
    }
    if (t.startsWith('# ')) {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
      html.push(`<h1>${escapeXmlText(t.slice(2))}</h1>`);
    } else if (t.startsWith('## ')) {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
      html.push(`<h2>${escapeXmlText(t.slice(3))}</h2>`);
    } else if (t.startsWith('### ')) {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
      html.push(`<h3>${escapeXmlText(t.slice(4))}</h3>`);
    } else if (/^[-*+]\s+/.test(t)) {
      if (!inList) {
        html.push('<ul>');
        inList = true;
      }
      html.push(`<li>${escapeXmlText(t.replace(/^[-*+]\s+/, ''))}</li>`);
    } else {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
      html.push(`<p>${escapeXmlText(t)}</p>`);
    }
  }
  if (inList) html.push('</ul>');
  return html.join('');
}

function sanitizeHtmlForSvgForeignObject(rawHtml: string, palette: CardPalette): string {
  const tpl = document.createElement('div');
  tpl.innerHTML = rawHtml;

  // 移除跨域图片与交互控件，避免污染 Canvas 导致 toDataURL 报错
  tpl.querySelectorAll('script, iframe, video, audio, input, textarea, select').forEach((el) =>
    el.remove(),
  );
  tpl.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    if (!src.startsWith('data:image/')) {
      const alt = img.getAttribute('alt') || '图片';
      const span = document.createElement('span');
      span.textContent = `[图片: ${alt}]`;
      span.style.color = palette.textMuted;
      span.style.fontSize = '12px';
      img.replaceWith(span);
    }
  });

  const serializer = new XMLSerializer();
  return Array.from(tpl.childNodes)
    .map((node) => serializer.serializeToString(node))
    .join('');
}

export async function exportDocumentAsLongPng(params: {
  fileName: string;
  markdown: string;
  renderedHtml: string;
  theme: ThemeId;
}): Promise<string> {
  const palette = resolveCardPalette(params.theme);
  const title = extractReportTitle(params.markdown, params.fileName);
  const dateStr = new Date().toISOString().slice(0, 10);
  const rawHtml = params.renderedHtml.trim() || fallbackMarkdownToBasicHtml(params.markdown);

  const cardWidth = 780;
  const css = `
    .sw-card-outer {
      box-sizing: border-box;
      width: ${cardWidth}px;
      padding: 28px;
      background: ${palette.outerBg};
      font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif;
      color: ${palette.textPrimary};
    }
    .sw-card-inner {
      box-sizing: border-box;
      background: ${palette.cardBg};
      border: 1px solid ${palette.border};
      border-radius: 18px;
      padding: 32px 36px 26px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
      line-height: 1.75;
      font-size: 15px;
      word-break: break-word;
    }
    .sw-card-inner h1 {
      font-size: 24px;
      font-weight: 700;
      margin: 0 0 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid ${palette.border};
      line-height: 1.35;
    }
    .sw-card-inner h2 {
      font-size: 18px;
      font-weight: 650;
      margin: 20px 0 8px;
      color: ${palette.accent};
      line-height: 1.4;
    }
    .sw-card-inner h3 {
      font-size: 16px;
      font-weight: 600;
      margin: 16px 0 6px;
    }
    .sw-card-inner p { margin: 8px 0; }
    .sw-card-inner ul, .sw-card-inner ol { margin: 8px 0; padding-left: 22px; }
    .sw-card-inner li { margin: 5px 0; }
    .sw-card-inner code {
      background: ${palette.codeBg};
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 13px;
      font-family: "Cascadia Mono", "SF Mono", Consolas, monospace;
    }
    .sw-card-inner pre {
      background: ${palette.codeBg};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      padding: 12px 14px;
      overflow: hidden;
      white-space: pre-wrap;
      font-size: 13px;
      line-height: 1.55;
    }
    .sw-card-inner pre code { background: transparent; padding: 0; }
    .sw-card-inner blockquote {
      margin: 12px 0;
      padding: 8px 14px;
      border-left: 3px solid ${palette.accent};
      color: ${palette.textMuted};
      background: ${palette.codeBg};
      border-radius: 0 8px 8px 0;
    }
    .sw-card-inner table {
      width: 100%;
      border-collapse: collapse;
      margin: 14px 0;
      font-size: 13px;
    }
    .sw-card-inner th, .sw-card-inner td {
      border: 1px solid ${palette.border};
      padding: 7px 10px;
      text-align: left;
    }
    .sw-card-inner th { background: ${palette.codeBg}; font-weight: 600; }
    .sw-card-footer {
      margin-top: 22px;
      padding-top: 12px;
      border-top: 1px dashed ${palette.border};
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: ${palette.textMuted};
    }
  `;

  // 1. 在离屏容器中精确测量实际排版高度
  const measureHost = document.createElement('div');
  measureHost.style.position = 'fixed';
  measureHost.style.left = '-99999px';
  measureHost.style.top = '0';
  measureHost.style.width = `${cardWidth}px`;
  measureHost.style.pointerEvents = 'none';
  measureHost.innerHTML = `<style>${css}</style><div class="sw-card-outer"><div class="sw-card-inner">${rawHtml}<div class="sw-card-footer"><span>${escapeXmlText(title)}</span><span>ShowWorker · ${dateStr}</span></div></div></div>`;
  document.body.appendChild(measureHost);

  const outerEl = measureHost.querySelector('.sw-card-outer') as HTMLElement;
  const measuredHeight = Math.min(14000, Math.max(260, Math.ceil(outerEl.getBoundingClientRect().height)));
  document.body.removeChild(measureHost);

  // 2. 序列化为合法 XHTML 注入 SVG foreignObject 并以 2x 高清渲染至 Canvas
  const xhtmlBody = sanitizeHtmlForSvgForeignObject(rawHtml, palette);
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${cardWidth}" height="${measuredHeight}">
    <foreignObject width="100%" height="100%">
      <div xmlns="http://www.w3.org/1999/xhtml">
        <style>${escapeXmlText(css)}</style>
        <div class="sw-card-outer">
          <div class="sw-card-inner">
            ${xhtmlBody}
            <div class="sw-card-footer">
              <span>${escapeXmlText(title)}</span>
              <span>ShowWorker · ${dateStr}</span>
            </div>
          </div>
        </div>
      </div>
    </foreignObject>
  </svg>`;

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('生成分享长图画布失败'));
    el.src = svgDataUrl;
  });

  const scale = measuredHeight > 7000 ? 1.5 : 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(cardWidth * scale);
  canvas.height = Math.round(measuredHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法初始化 2D 画布上下文');
  }
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0);

  const pngDataUrl = canvas.toDataURL('image/png');

  if (isTauriRuntime) {
    return invoke<string>('doc_export_png', {
      title: params.fileName || title,
      base64Png: pngDataUrl,
    });
  }

  // 浏览器预览环境回退为触发下载
  const a = document.createElement('a');
  const cleanTitle = (params.fileName || title).replace(/\.(md|markdown|mdx)$/i, '');
  a.href = pngDataUrl;
  a.download = `${cleanTitle}-长图.png`;
  a.click();
  return `${cleanTitle}-长图.png`;
}

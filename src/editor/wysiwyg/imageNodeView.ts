import type { RefObject } from 'react';
import type { Node as ProseMirrorNode } from '@milkdown/prose/model';
import { htmlSchema, imageSchema } from '@milkdown/preset-commonmark';
import { $view } from '@milkdown/utils';

export interface ParsedHtmlImg {
  src: string;
  alt: string;
  title: string;
  width?: string;
  height?: string;
}

/**
 * 解析独立行内 HTML `<img ...>` 标签属性，不处理其它 HTML 片段。
 */
export function parseHtmlImgTag(rawHtml: string): ParsedHtmlImg | null {
  const match = /^\s*<img\b([^>]*?)\/?\s*>\s*$/i.exec(rawHtml);
  if (!match) {
    return null;
  }

  const attrsRaw = match[1] ?? '';
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrsRaw)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }

  const src = (attrs.src ?? '').trim();
  if (!src) {
    return null;
  }

  return {
    src,
    alt: attrs.alt ?? '',
    title: attrs.title ?? '',
    width: attrs.width?.trim() || undefined,
    height: attrs.height?.trim() || undefined,
  };
}

/**
 * 打开图片全屏放大预览弹窗，支持滚轮之外的按钮缩放与 Esc / 遮罩关闭。
 */
export function openImageLightbox(src: string, alt: string): () => void {
  const overlay = document.createElement('div');
  overlay.className = 'sw-diagram-lightbox no-print';

  const dialog = document.createElement('div');
  dialog.className = 'sw-diagram-lightbox-dialog';

  const header = document.createElement('div');
  header.className = 'sw-diagram-lightbox-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'font-medium text-xs truncate';
  titleEl.textContent = alt ? `${alt} · 图片放大查看` : '图片放大查看';

  const ctrlBar = document.createElement('div');
  ctrlBar.className = 'flex items-center gap-1.5';

  const body = document.createElement('div');
  body.className = 'sw-diagram-lightbox-body thin-scroll';

  const centerWrap = document.createElement('div');
  centerWrap.className = 'sw-mermaid-svg';

  const previewImg = document.createElement('img');
  previewImg.className = 'sw-image-lightbox-img';
  previewImg.src = src;
  previewImg.alt = alt;

  let zoom = 1;
  let baseWidth = 0;

  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'text-[11px] font-editor-mono px-1.5';

  const applyZoom = (nextZoom: number) => {
    zoom = Math.max(0.25, Math.min(4, nextZoom));
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    if (zoom === 1) {
      previewImg.style.width = '';
      previewImg.style.maxWidth = '100%';
    } else {
      const measured = baseWidth || previewImg.naturalWidth || previewImg.getBoundingClientRect().width || 800;
      previewImg.style.width = `${Math.round(measured * zoom)}px`;
      previewImg.style.maxWidth = 'none';
    }
  };

  previewImg.addEventListener('load', () => {
    baseWidth = previewImg.naturalWidth || previewImg.getBoundingClientRect().width || 800;
  });

  const makeBtn = (label: string, onClick: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw-diagram-btn';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  };

  const cleanup = () => {
    window.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      cleanup();
    }
  };

  ctrlBar.appendChild(makeBtn('－', () => applyZoom(zoom - 0.25)));
  ctrlBar.appendChild(zoomLabel);
  ctrlBar.appendChild(makeBtn('100%', () => applyZoom(1)));
  ctrlBar.appendChild(makeBtn('＋', () => applyZoom(zoom + 0.25)));
  ctrlBar.appendChild(makeBtn('关闭', cleanup));

  header.appendChild(titleEl);
  header.appendChild(ctrlBar);

  centerWrap.appendChild(previewImg);
  body.appendChild(centerWrap);
  dialog.appendChild(header);
  dialog.appendChild(body);
  overlay.appendChild(dialog);

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) cleanup();
  });
  window.addEventListener('keydown', onKeyDown);
  document.body.appendChild(overlay);
  applyZoom(1);

  return cleanup;
}

function normalizeCssDimension(raw?: string): string {
  if (!raw) return '';
  return /^\d+(?:\.\d+)?$/.test(raw) ? `${raw}px` : raw;
}

/**
 * 为标准 Markdown 图片节点 `![alt](src)` 提供本地/相对路径解析与加载失败友好降级。
 * 不修改底层 ProseMirror `node.attrs.src`，确保保存 Markdown 时无损往返。
 */
export function createImageNodeView(
  resolveSrcRef: RefObject<(rawSrc: string) => string>,
) {
  return $view(imageSchema.node, () => (initialNode) => {
    let currentNode: ProseMirrorNode = initialNode;
    let activeLightboxCleanup: (() => void) | null = null;
    let lastRawSrc = '';

    const wrap = document.createElement('span');
    wrap.className = 'sw-image-wrap';

    const img = document.createElement('img');
    img.className = 'sw-markdown-img';
    img.loading = 'lazy';
    img.decoding = 'async';

    const fallback = document.createElement('span');
    fallback.className = 'sw-image-fallback';
    fallback.style.display = 'none';

    wrap.appendChild(img);
    wrap.appendChild(fallback);

    const syncAttrs = (node: ProseMirrorNode) => {
      const rawSrc = String(node.attrs.src ?? '');
      const alt = String(node.attrs.alt ?? '');
      const title = String(node.attrs.title ?? '');
      const resolvedSrc = resolveSrcRef.current(rawSrc);

      img.alt = alt;
      img.title = title || alt || '双击放大查看图片';
      fallback.textContent = `图片加载失败：${alt || rawSrc || '(未指定路径)'}`;
      fallback.title = rawSrc;

      if (rawSrc !== lastRawSrc || img.getAttribute('src') !== resolvedSrc) {
        lastRawSrc = rawSrc;
        img.style.display = resolvedSrc ? '' : 'none';
        fallback.style.display = resolvedSrc ? 'none' : 'inline-flex';
        img.src = resolvedSrc;
      }
    };

    img.addEventListener('load', () => {
      img.style.display = '';
      fallback.style.display = 'none';
    });

    img.addEventListener('error', () => {
      img.style.display = 'none';
      fallback.style.display = 'inline-flex';
    });

    img.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!img.src || fallback.style.display !== 'none') return;
      activeLightboxCleanup?.();
      activeLightboxCleanup = openImageLightbox(img.src, img.alt);
    });

    syncAttrs(initialNode);

    return {
      dom: wrap,
      update(updatedNode: ProseMirrorNode) {
        if (updatedNode.type !== currentNode.type) return false;
        currentNode = updatedNode;
        syncAttrs(updatedNode);
        return true;
      },
      ignoreMutation: () => true,
      destroy() {
        activeLightboxCleanup?.();
        activeLightboxCleanup = null;
      },
    };
  });
}

/**
 * 兼容 Typora 常见行内 HTML `<img src="..." width="...">` 图片标签渲染。
 */
export function createHtmlImageNodeView(
  resolveSrcRef: RefObject<(rawSrc: string) => string>,
) {
  return $view(htmlSchema.node, () => (initialNode) => {
    let currentNode: ProseMirrorNode = initialNode;
    const initialRaw = String(initialNode.attrs.value ?? '');
    const initialParsed = parseHtmlImgTag(initialRaw);

    if (!initialParsed) {
      const span = document.createElement('span');
      span.dataset.value = initialRaw;
      span.dataset.type = 'html';
      span.textContent = initialRaw;

      return {
        dom: span,
        update(updatedNode: ProseMirrorNode) {
          if (updatedNode.type !== currentNode.type) return false;
          const nextRaw = String(updatedNode.attrs.value ?? '');
          if (parseHtmlImgTag(nextRaw)) return false;
          currentNode = updatedNode;
          span.dataset.value = nextRaw;
          span.textContent = nextRaw;
          return true;
        },
        ignoreMutation: () => true,
      };
    }

    let activeLightboxCleanup: (() => void) | null = null;
    let lastRawSrc = '';

    const wrap = document.createElement('span');
    wrap.className = 'sw-image-wrap';
    wrap.dataset.type = 'html';
    wrap.dataset.value = initialRaw;

    const img = document.createElement('img');
    img.className = 'sw-markdown-img';
    img.loading = 'lazy';
    img.decoding = 'async';

    const fallback = document.createElement('span');
    fallback.className = 'sw-image-fallback';
    fallback.style.display = 'none';

    wrap.appendChild(img);
    wrap.appendChild(fallback);

    const syncHtmlImg = (rawHtml: string, parsed: ParsedHtmlImg) => {
      const resolvedSrc = resolveSrcRef.current(parsed.src);
      wrap.dataset.value = rawHtml;
      img.alt = parsed.alt;
      img.title = parsed.title || parsed.alt || '双击放大查看图片';
      img.style.width = normalizeCssDimension(parsed.width);
      img.style.height = normalizeCssDimension(parsed.height);
      fallback.textContent = `图片加载失败：${parsed.alt || parsed.src}`;
      fallback.title = parsed.src;

      if (parsed.src !== lastRawSrc || img.getAttribute('src') !== resolvedSrc) {
        lastRawSrc = parsed.src;
        img.style.display = '';
        fallback.style.display = 'none';
        img.src = resolvedSrc;
      }
    };

    img.addEventListener('load', () => {
      img.style.display = '';
      fallback.style.display = 'none';
    });

    img.addEventListener('error', () => {
      img.style.display = 'none';
      fallback.style.display = 'inline-flex';
    });

    img.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!img.src || fallback.style.display !== 'none') return;
      activeLightboxCleanup?.();
      activeLightboxCleanup = openImageLightbox(img.src, img.alt);
    });

    syncHtmlImg(initialRaw, initialParsed);

    return {
      dom: wrap,
      update(updatedNode: ProseMirrorNode) {
        if (updatedNode.type !== currentNode.type) return false;
        const nextRaw = String(updatedNode.attrs.value ?? '');
        const nextParsed = parseHtmlImgTag(nextRaw);
        if (!nextParsed) return false;
        currentNode = updatedNode;
        syncHtmlImg(nextRaw, nextParsed);
        return true;
      },
      ignoreMutation: () => true,
      destroy() {
        activeLightboxCleanup?.();
        activeLightboxCleanup = null;
      },
    };
  });
}

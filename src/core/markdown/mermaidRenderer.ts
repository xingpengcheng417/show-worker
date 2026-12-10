import mermaid from 'mermaid';
import {
  normalizeMermaidSvg,
  prepareDiagramForMermaid,
  repairMermaidSyntax,
  type DiagramCompatType,
} from './mermaidCompat';

export interface RenderDiagramResult {
  svg: string;
  compatType: DiagramCompatType;
  badgeLabel: string;
  autoRepaired: boolean;
}

const MAX_CACHE_ENTRIES = 120;
const svgCache = new Map<string, RenderDiagramResult>();
const themeListeners = new Set<(isDark: boolean) => void>();

let currentDarkTheme = false;
let initializedTheme: 'dark' | 'default' | null = null;
let renderSeq = 0;
let renderQueue: Promise<unknown> = Promise.resolve();

export function getMermaidTheme(): boolean {
  return currentDarkTheme;
}

export function setMermaidTheme(isDark: boolean): void {
  if (currentDarkTheme === isDark) return;
  currentDarkTheme = isDark;
  themeListeners.forEach((listener) => {
    try {
      listener(isDark);
    } catch {
      // ignore listener errors
    }
  });
}

export function subscribeMermaidTheme(listener: (isDark: boolean) => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function getHiddenRenderHost(): HTMLDivElement {
  const existing = document.getElementById('sw-mermaid-render-host');
  if (existing instanceof HTMLDivElement) {
    return existing;
  }
  const host = document.createElement('div');
  host.id = 'sw-mermaid-render-host';
  host.setAttribute('aria-hidden', 'true');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.style.width = '1200px';
  host.style.visibility = 'hidden';
  host.style.pointerEvents = 'none';
  host.style.zIndex = '-1';
  document.body.appendChild(host);
  return host;
}

function ensureMermaidInitialized(isDark: boolean): void {
  const targetTheme: 'dark' | 'default' = isDark ? 'dark' : 'default';
  if (initializedTheme === targetTheme) return;

  mermaid.initialize({
    startOnLoad: false,
    theme: targetTheme,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    fontFamily: '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Hiragino Sans GB", sans-serif',
    flowchart: {
      htmlLabels: true,
      useMaxWidth: true,
      curve: 'basis',
    },
    sequence: {
      useMaxWidth: true,
    },
    er: {
      useMaxWidth: true,
    },
    gantt: {
      useMaxWidth: true,
    },
  });
  initializedTheme = targetTheme;
}

function cacheResult(key: string, value: RenderDiagramResult): void {
  if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = svgCache.keys().next().value;
    if (oldestKey !== undefined) {
      svgCache.delete(oldestKey);
    }
  }
  svgCache.set(key, value);
}

async function attemptRender(code: string, host: HTMLDivElement): Promise<string> {
  const renderId = `sw_mmd_${++renderSeq}`;
  try {
    const result = await mermaid.render(renderId, code, host);
    if (!result?.svg || !result.svg.includes('<svg')) {
      throw new Error('Mermaid 返回了空的 SVG 内容');
    }
    return normalizeMermaidSvg(result.svg);
  } finally {
    host.innerHTML = '';
    document.getElementById(`d${renderId}`)?.remove();
    document.getElementById(renderId)?.remove();
  }
}

/**
 * 使用全局串行队列与离屏可测量宿主渲染流程图，内置 Stage-1 原生与 Stage-2 语法兼容修复双通道。
 */
export function renderDiagramToSvg(
  rawSource: string,
  language: string | undefined,
  isDark: boolean,
): Promise<RenderDiagramResult> {
  const cacheKey = `${isDark ? 'dark' : 'light'}::${language ?? ''}::${rawSource}`;
  const cached = svgCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  const job = renderQueue.then(async (): Promise<RenderDiagramResult> => {
    const cachedInsideQueue = svgCache.get(cacheKey);
    if (cachedInsideQueue) {
      return cachedInsideQueue;
    }

    const prepared = prepareDiagramForMermaid(rawSource, language);
    if (!prepared.primaryCode.trim()) {
      throw new Error('流程图内容为空');
    }

    ensureMermaidInitialized(isDark);
    const host = getHiddenRenderHost();

    try {
      const svg = await attemptRender(prepared.primaryCode, host);
      const output: RenderDiagramResult = {
        svg,
        compatType: prepared.compatType,
        badgeLabel: prepared.badgeLabel,
        autoRepaired: false,
      };
      cacheResult(cacheKey, output);
      return output;
    } catch (stage1Err) {
      const repaired = repairMermaidSyntax(prepared.primaryCode);
      if (repaired !== prepared.primaryCode) {
        try {
          const svg = await attemptRender(repaired, host);
          const output: RenderDiagramResult = {
            svg,
            compatType: prepared.compatType,
            badgeLabel: prepared.badgeLabel,
            autoRepaired: true,
          };
          cacheResult(cacheKey, output);
          return output;
        } catch {
          // 兼容修复仍未通过，抛出最贴近原文的 Stage-1 报错信息
        }
      }

      throw new Error(
        stage1Err instanceof Error ? stage1Err.message : 'Mermaid 语法解析失败',
      );
    }
  });

  renderQueue = job.catch(() => {});
  return job;
}

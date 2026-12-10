import type { RefObject } from 'react';
import type { Node as ProseMirrorNode } from '@milkdown/prose/model';
import { Selection } from '@milkdown/prose/state';
import type { ViewMutationRecord } from '@milkdown/prose/view';
import { codeBlockSchema } from '@milkdown/preset-commonmark';
import { $view } from '@milkdown/utils';
import {
  isDiagramCodeBlock,
  isExplicitDiagramLanguage,
  normalizeFenceLang,
} from '@/core/markdown/mermaidCompat';
import {
  getMermaidTheme,
  renderDiagramToSvg,
  subscribeMermaidTheme,
} from '@/core/markdown/mermaidRenderer';

export function createDiagramCodeBlockView(
  onNotifyRef: RefObject<((msg: string) => void) | undefined>,
) {
  return $view(codeBlockSchema.node, () => (initialNode, view, getPos) => {
    let currentNode: ProseMirrorNode = initialNode;
    const initialLang = String(initialNode.attrs.language ?? '');
    const initialIsDiagram = isDiagramCodeBlock(initialLang, initialNode.textContent, true);

    // =========================================================
    // 1. 普通代码块：保持极简原生 <pre><code> 结构，不干预编辑性能
    // =========================================================
    if (!initialIsDiagram) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      if (initialLang) {
        pre.dataset.language = initialLang;
      }
      pre.appendChild(code);

      return {
        dom: pre,
        contentDOM: code,
        update(updatedNode: ProseMirrorNode) {
          if (updatedNode.type !== currentNode.type) return false;
          const nextLang = String(updatedNode.attrs.language ?? '');
          const norm = normalizeFenceLang(nextLang);
          // 若语言切换为 mermaid/flow 等，或无标签块输入了完整流程图，立即重建升级为流程图视图
          if (
            isExplicitDiagramLanguage(nextLang) ||
            ((norm === '' || norm === 'diagram') &&
              isDiagramCodeBlock(nextLang, updatedNode.textContent, true))
          ) {
            return false;
          }
          currentNode = updatedNode;
          if (nextLang) {
            pre.dataset.language = nextLang;
          } else {
            delete pre.dataset.language;
          }
          return true;
        },
      };
    }

    // =========================================================
    // 2. 流程图 / Mermaid / Flowchart / Sequence 就地渲染视图
    // =========================================================
    const dom = document.createElement('div');
    dom.className = 'sw-diagram-block';
    dom.dataset.diagramBlock = 'true';
    if (initialLang) {
      dom.dataset.language = initialLang;
    }

    // 顶部极简操作栏
    const toolbar = document.createElement('div');
    toolbar.className = 'sw-diagram-toolbar no-print';
    toolbar.setAttribute('contenteditable', 'false');

    const leftMeta = document.createElement('div');
    leftMeta.className = 'sw-diagram-meta';

    const badge = document.createElement('span');
    badge.className = 'sw-diagram-badge';
    badge.textContent = 'Mermaid 图表';

    const compatTag = document.createElement('span');
    compatTag.className = 'sw-diagram-compat-tag';
    compatTag.style.display = 'none';
    compatTag.textContent = '已自动兼容';

    leftMeta.appendChild(badge);
    leftMeta.appendChild(compatTag);

    const actions = document.createElement('div');
    actions.className = 'sw-diagram-actions';

    const toggleSourceBtn = document.createElement('button');
    toggleSourceBtn.type = 'button';
    toggleSourceBtn.className = 'sw-diagram-btn';
    toggleSourceBtn.textContent = '编辑源码';

    const zoomBtn = document.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'sw-diagram-btn';
    zoomBtn.textContent = '放大';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'sw-diagram-btn';
    copyBtn.textContent = '复制';

    actions.appendChild(toggleSourceBtn);
    actions.appendChild(zoomBtn);
    actions.appendChild(copyBtn);

    toolbar.appendChild(leftMeta);
    toolbar.appendChild(actions);

    // 矢量图表实时预览区
    const preview = document.createElement('div');
    preview.className = 'sw-mermaid-preview';
    preview.setAttribute('contenteditable', 'false');
    preview.title = '双击展开 / 收起流程图源码';

    const statusLine = document.createElement('div');
    statusLine.className = 'sw-diagram-loading';
    statusLine.textContent = '正在渲染流程图...';

    const svgHost = document.createElement('div');
    svgHost.className = 'sw-mermaid-svg';

    const errorBox = document.createElement('div');
    errorBox.className = 'sw-diagram-error';
    errorBox.style.display = 'none';

    preview.appendChild(statusLine);
    preview.appendChild(svgHost);
    preview.appendChild(errorBox);

    // 可编辑源码区（始终挂载在 DOM 内，仅通过 CSS 控制折叠，保护 ProseMirror contentDOM 不脱离）
    const sourcePre = document.createElement('pre');
    sourcePre.className = 'sw-diagram-source is-collapsed';
    if (initialLang) {
      sourcePre.dataset.language = initialLang;
    }
    const contentDOM = document.createElement('code');
    sourcePre.appendChild(contentDOM);

    dom.appendChild(toolbar);
    dom.appendChild(preview);
    dom.appendChild(sourcePre);

    let pinnedOpen = false;
    let disposed = false;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    let renderToken = 0;
    let lastRenderedSvg = '';
    let activeLightboxCleanup: (() => void) | null = null;

    const syncSourceVisibility = () => {
      if (pinnedOpen) {
        dom.classList.add('is-pinned');
        toggleSourceBtn.textContent = '收起源码';
      } else {
        dom.classList.remove('is-pinned');
        toggleSourceBtn.textContent = '编辑源码';
      }
    };

    const toggleSourcePanel = (forceOpen?: boolean) => {
      const next = typeof forceOpen === 'boolean' ? forceOpen : !pinnedOpen;
      pinnedOpen = next;
      syncSourceVisibility();

      if (!next) {
        dom.classList.remove('is-cursor-inside');
        if (document.activeElement instanceof HTMLElement && dom.contains(document.activeElement)) {
          document.activeElement.blur();
        }
        return;
      }

      // 展开源码时将焦点平滑落回源码块内部，方便直接键盘修改
      try {
        const pos = typeof getPos === 'function' ? getPos() : undefined;
        if (typeof pos === 'number') {
          const innerPos = Math.min(view.state.doc.content.size, pos + 1);
          const resolved = view.state.doc.resolve(innerPos);
          view.dispatch(view.state.tr.setSelection(Selection.near(resolved)));
          view.focus();
        }
      } catch {
        // ignore focus fallback errors
      }
    };

    const openLightbox = () => {
      if (!lastRenderedSvg) return;
      activeLightboxCleanup?.();

      const overlay = document.createElement('div');
      overlay.className = 'sw-diagram-lightbox no-print';

      const dialog = document.createElement('div');
      dialog.className = 'sw-diagram-lightbox-dialog';

      const header = document.createElement('div');
      header.className = 'sw-diagram-lightbox-header';

      const titleEl = document.createElement('span');
      titleEl.className = 'font-medium text-xs';
      titleEl.textContent = `${badge.textContent || '流程图'} · 放大查看`;

      const ctrlBar = document.createElement('div');
      ctrlBar.className = 'flex items-center gap-1.5';

      let zoom = 1;
      const body = document.createElement('div');
      body.className = 'sw-diagram-lightbox-body thin-scroll';

      const inner = document.createElement('div');
      inner.className = 'sw-mermaid-svg';
      inner.innerHTML = lastRenderedSvg;

      const svgEl = inner.querySelector('svg');
      const attrW = svgEl?.getAttribute('width');
      const parsedW = attrW ? Number.parseFloat(attrW) : 0;
      const baseWidth = Number.isFinite(parsedW) && parsedW > 40 ? parsedW : 760;

      const zoomLabel = document.createElement('span');
      zoomLabel.className = 'text-[11px] font-editor-mono px-1.5';

      const applyZoom = (nextZoom: number) => {
        zoom = Math.max(0.4, Math.min(3, nextZoom));
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        if (svgEl) {
          svgEl.style.width = `${Math.round(baseWidth * zoom)}px`;
          svgEl.style.maxWidth = 'none';
          svgEl.style.height = 'auto';
        }
      };

      const makeBtn = (label: string, onClick: () => void) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sw-diagram-btn';
        b.textContent = label;
        b.addEventListener('click', onClick);
        return b;
      };

      const zoomOutBtn = makeBtn('－', () => applyZoom(zoom - 0.2));
      const zoomResetBtn = makeBtn('100%', () => applyZoom(1));
      const zoomInBtn = makeBtn('＋', () => applyZoom(zoom + 0.2));

      const cleanup = () => {
        window.removeEventListener('keydown', onKeyDown);
        overlay.remove();
        if (activeLightboxCleanup === cleanup) {
          activeLightboxCleanup = null;
        }
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          cleanup();
        }
      };

      const closeBtn = makeBtn('关闭', cleanup);

      ctrlBar.appendChild(zoomOutBtn);
      ctrlBar.appendChild(zoomLabel);
      ctrlBar.appendChild(zoomResetBtn);
      ctrlBar.appendChild(zoomInBtn);
      ctrlBar.appendChild(closeBtn);

      header.appendChild(titleEl);
      header.appendChild(ctrlBar);

      body.appendChild(inner);
      dialog.appendChild(header);
      dialog.appendChild(body);
      overlay.appendChild(dialog);

      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) cleanup();
      });
      window.addEventListener('keydown', onKeyDown);
      document.body.appendChild(overlay);
      applyZoom(1);
      activeLightboxCleanup = cleanup;
    };

    const preventStealFocus = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    toggleSourceBtn.addEventListener('mousedown', preventStealFocus);
    toggleSourceBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSourcePanel();
    });

    zoomBtn.addEventListener('mousedown', preventStealFocus);
    zoomBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLightbox();
    });

    copyBtn.addEventListener('mousedown', preventStealFocus);
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = currentNode.textContent;
      void navigator.clipboard
        .writeText(text)
        .then(() => onNotifyRef.current?.('已复制流程图源码'))
        .catch(() => onNotifyRef.current?.('复制失败，请展开源码手动复制'));
    });

    preview.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSourcePanel();
    });

    const runRender = async () => {
      if (disposed) return;
      const token = ++renderToken;
      const src = currentNode.textContent;
      const lang = String(currentNode.attrs.language ?? '');

      if (!src.trim()) {
        svgHost.innerHTML = '';
        lastRenderedSvg = '';
        statusLine.style.display = 'block';
        statusLine.textContent = '空流程图块，点击「编辑源码」输入节点与连线...';
        errorBox.style.display = 'none';
        dom.classList.remove('has-error');
        return;
      }

      if (!lastRenderedSvg) {
        statusLine.style.display = 'block';
        statusLine.textContent = '正在渲染流程图...';
      }

      try {
        const res = await renderDiagramToSvg(src, lang, getMermaidTheme());
        if (disposed || token !== renderToken) return;

        lastRenderedSvg = res.svg;
        svgHost.innerHTML = res.svg;
        statusLine.style.display = 'none';
        errorBox.style.display = 'none';
        dom.classList.remove('has-error');
        badge.textContent = res.badgeLabel;
        compatTag.style.display = res.autoRepaired ? 'inline-flex' : 'none';
      } catch (err) {
        if (disposed || token !== renderToken) return;

        const errMsg = err instanceof Error ? err.message : String(err);
        statusLine.style.display = 'none';
        compatTag.style.display = 'none';
        svgHost.innerHTML = '';
        lastRenderedSvg = '';
        errorBox.style.display = 'block';
        errorBox.innerHTML = '';

        const errTitle = document.createElement('div');
        errTitle.className = 'sw-diagram-error-title';
        errTitle.textContent = '流程图语法待检查（已自动展开源码供修改）';

        const errDetail = document.createElement('pre');
        errDetail.className = 'sw-diagram-error-detail';
        errDetail.textContent = errMsg;

        errorBox.appendChild(errTitle);
        errorBox.appendChild(errDetail);
        dom.classList.add('has-error');
      }
    };

    const scheduleRender = (delayMs: number) => {
      if (renderTimer !== null) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      if (delayMs <= 0) {
        void runRender();
      } else {
        renderTimer = setTimeout(() => {
          renderTimer = null;
          void runRender();
        }, delayMs);
      }
    };

    const unsubscribeTheme = subscribeMermaidTheme(() => {
      scheduleRender(0);
    });

    scheduleRender(0);

    return {
      dom,
      contentDOM,
      update(updatedNode: ProseMirrorNode) {
        if (updatedNode.type !== currentNode.type) return false;

        const prevLang = String(currentNode.attrs.language ?? '');
        const nextLang = String(updatedNode.attrs.language ?? '');
        const normNextLang = normalizeFenceLang(nextLang);

        // 若用户显式修改成了非图表语言（如 ts/python），交还给普通代码块 NodeView
        if (
          normNextLang &&
          normNextLang !== 'diagram' &&
          !isExplicitDiagramLanguage(nextLang)
        ) {
          return false;
        }

        const contentChanged =
          updatedNode.textContent !== currentNode.textContent || nextLang !== prevLang;
        currentNode = updatedNode;

        if (nextLang) {
          dom.dataset.language = nextLang;
          sourcePre.dataset.language = nextLang;
        } else {
          delete dom.dataset.language;
          delete sourcePre.dataset.language;
        }

        if (contentChanged) {
          scheduleRender(220);
        }
        return true;
      },
      ignoreMutation(mutation: ViewMutationRecord) {
        if (mutation.type === 'selection') return false;
        return !contentDOM.contains(mutation.target);
      },
      stopEvent(event: Event) {
        return event.target instanceof Node && !contentDOM.contains(event.target);
      },
      destroy() {
        disposed = true;
        if (renderTimer !== null) {
          clearTimeout(renderTimer);
          renderTimer = null;
        }
        unsubscribeTheme();
        activeLightboxCleanup?.();
      },
    };
  });
}

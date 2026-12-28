import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/utils';
import {
  computeReplacementText,
  EMPTY_FIND_STATE,
  findTextMatches,
  type DocSearchOptions,
  type EditorFindState,
} from '@/core/markdown/docSearch';

export interface ProseFindRange {
  from: number;
  to: number;
}

export type FindPluginMeta =
  | { type: 'set'; options: DocSearchOptions; resetIndex?: boolean }
  | { type: 'step'; delta: 1 | -1 }
  | { type: 'clear' };

interface FindPluginState {
  options: DocSearchOptions;
  matches: ProseFindRange[];
  activeIndex: number;
  error: string | null;
  decorations: DecorationSet;
}

export const findReplacePluginKey = new PluginKey<FindPluginState>('showworker-find-replace');

const EMPTY_OPTIONS: DocSearchOptions = {
  query: '',
  caseSensitive: false,
  regex: false,
};

function buildDecorations(
  doc: EditorView['state']['doc'],
  matches: ProseFindRange[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decos = matches.map((m, idx) =>
    Decoration.inline(m.from, m.to, {
      class: idx === activeIndex ? 'sw-find-match sw-find-match-active' : 'sw-find-match',
    }),
  );
  return DecorationSet.create(doc, decos);
}

function collectProseMatches(
  doc: EditorView['state']['doc'],
  options: DocSearchOptions,
): { matches: ProseFindRange[]; error: string | null } {
  if (!options.query) {
    return { matches: [], error: null };
  }

  const matches: ProseFindRange[] = [];
  let firstError: string | null = null;
  const maxMatches = 2000;

  doc.descendants((node, pos) => {
    if (firstError || matches.length >= maxMatches) return false;
    if (!node.isTextblock) return true;

    let blockText = '';
    const posMap: number[] = [];
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const basePos = pos + 1 + offset;
        for (let i = 0; i < child.text.length; i += 1) {
          posMap.push(basePos + i);
        }
        blockText += child.text;
      } else if (child.type.name === 'hard_break') {
        posMap.push(pos + 1 + offset);
        blockText += '\n';
      } else if (child.isInline) {
        posMap.push(-1);
        blockText += '\uFFFC';
      }
    });

    if (!blockText) return false;
    const { matches: found, error } = findTextMatches(
      blockText,
      options,
      maxMatches - matches.length,
    );
    if (error) {
      firstError = error;
      return false;
    }

    for (const m of found) {
      let valid = true;
      for (let i = m.start; i < m.end; i += 1) {
        if (posMap[i] === undefined || posMap[i] < 0) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      const from = posMap[m.start];
      const endLast = posMap[m.end - 1];
      matches.push({ from, to: endLast + 1 });
    }
    return false;
  });

  return { matches, error: firstError };
}

function emptyPluginState(): FindPluginState {
  return {
    options: EMPTY_OPTIONS,
    matches: [],
    activeIndex: -1,
    error: null,
    decorations: DecorationSet.empty,
  };
}

function toPublicState(state: FindPluginState): EditorFindState {
  return {
    total: state.matches.length,
    activeIndex: state.activeIndex,
    error: state.error,
  };
}

export function scrollActiveMatchIntoView(container: HTMLElement | null) {
  if (!container) return;
  requestAnimationFrame(() => {
    const activeEl = container.querySelector('.sw-find-match-active');
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
  });
}

export function replaceCurrentProseMatch(view: EditorView, replacement: string): boolean {
  const st = findReplacePluginKey.getState(view.state);
  if (!st || st.matches.length === 0 || st.activeIndex < 0) return false;
  const target = st.matches[st.activeIndex];
  if (!target) return false;
  const matchedSlice = view.state.doc.textBetween(target.from, target.to, '\n');
  const nextText = computeReplacementText(matchedSlice, replacement, st.options);
  const tr = view.state.tr.insertText(nextText, target.from, target.to);
  view.dispatch(tr);
  return true;
}

export function replaceAllProseMatches(view: EditorView, replacement: string): number {
  const st = findReplacePluginKey.getState(view.state);
  if (!st || st.matches.length === 0) return 0;
  const count = st.matches.length;
  const tr = view.state.tr;
  for (let i = st.matches.length - 1; i >= 0; i -= 1) {
    const target = st.matches[i];
    const matchedSlice = view.state.doc.textBetween(target.from, target.to, '\n');
    const nextText = computeReplacementText(matchedSlice, replacement, st.options);
    tr.insertText(nextText, target.from, target.to);
  }
  view.dispatch(tr);
  return count;
}

export function createFindReplacePlugin(
  onSearchStateChangeRef: { current?: (state: EditorFindState) => void },
) {
  return $prose(
    () =>
      new Plugin<FindPluginState>({
        key: findReplacePluginKey,
        state: {
          init: () => emptyPluginState(),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(findReplacePluginKey) as FindPluginMeta | undefined;
            if (meta?.type === 'clear') {
              return emptyPluginState();
            }
            if (meta?.type === 'set') {
              const { matches, error } = collectProseMatches(newState.doc, meta.options);
              const queryChanged =
                meta.options.query !== prev.options.query ||
                meta.options.caseSensitive !== prev.options.caseSensitive ||
                meta.options.regex !== prev.options.regex;
              const activeIndex =
                matches.length === 0
                  ? -1
                  : meta.resetIndex || queryChanged || prev.activeIndex < 0
                    ? 0
                    : Math.min(prev.activeIndex, matches.length - 1);
              return {
                options: meta.options,
                matches,
                activeIndex,
                error,
                decorations: buildDecorations(newState.doc, matches, activeIndex),
              };
            }
            if (meta?.type === 'step') {
              if (prev.matches.length === 0) return prev;
              const nextIdx =
                (prev.activeIndex + meta.delta + prev.matches.length) % prev.matches.length;
              return {
                ...prev,
                activeIndex: nextIdx,
                decorations: buildDecorations(newState.doc, prev.matches, nextIdx),
              };
            }
            if (tr.docChanged && prev.options.query) {
              const { matches, error } = collectProseMatches(newState.doc, prev.options);
              const activeIndex =
                matches.length === 0
                  ? -1
                  : Math.max(0, Math.min(prev.activeIndex, matches.length - 1));
              return {
                ...prev,
                matches,
                activeIndex,
                error,
                decorations: buildDecorations(newState.doc, matches, activeIndex),
              };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return findReplacePluginKey.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
        view() {
          let lastSig = `${EMPTY_FIND_STATE.total}:${EMPTY_FIND_STATE.activeIndex}:`;
          return {
            update(view) {
              const st = findReplacePluginKey.getState(view.state);
              if (!st) return;
              const pub = toPublicState(st);
              const sig = `${pub.total}:${pub.activeIndex}:${pub.error ?? ''}`;
              if (sig !== lastSig) {
                lastSig = sig;
                onSearchStateChangeRef.current?.(pub);
              }
            },
          };
        },
      }),
  );
}

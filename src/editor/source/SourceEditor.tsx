import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { Sparkles } from 'lucide-react';
import { InlineAiPopover } from '@/components/InlineAiPopover';
import {
  computeReplacementText,
  EMPTY_FIND_STATE,
  findTextMatches,
  type DocSearchOptions,
  type EditorFindState,
  type TextMatchRange,
} from '@/core/markdown/docSearch';
import { tryConvertTsvToMarkdownTable } from '@/core/markdown/smartPaste';

export interface SourceEditorHandle {
  getSelectedSingleLineText: () => string;
  setSearch: (options: DocSearchOptions, resetIndex?: boolean) => void;
  findNext: () => void;
  findPrev: () => void;
  replaceCurrent: (replacement: string) => boolean;
  replaceAll: (replacement: string) => number;
  clearSearch: () => void;
}

interface SourceEditorProps {
  docId: string;
  value: string;
  scrollToLine: number | null;
  onChange: (nextValue: string) => void;
  onScrolled: () => void;
  onNotify?: (msg: string) => void;
  onSearchStateChange?: (state: EditorFindState) => void;
}

type CmFindMeta =
  | { type: 'set'; options: DocSearchOptions; resetIndex?: boolean }
  | { type: 'step'; delta: 1 | -1 }
  | { type: 'clear' };

interface CmFindState {
  options: DocSearchOptions;
  matches: TextMatchRange[];
  activeIndex: number;
  error: string | null;
  decorations: DecorationSet;
}

const cmFindEffect = StateEffect.define<CmFindMeta>();
const cmMatchMark = Decoration.mark({ class: 'sw-find-match' });
const cmActiveMark = Decoration.mark({ class: 'sw-find-match sw-find-match-active' });

const EMPTY_CM_OPTIONS: DocSearchOptions = {
  query: '',
  caseSensitive: false,
  regex: false,
};

function buildCmDecorations(matches: TextMatchRange[], activeIndex: number): DecorationSet {
  if (matches.length === 0) return Decoration.none;
  return Decoration.set(
    matches.map((m, idx) =>
      (idx === activeIndex ? cmActiveMark : cmMatchMark).range(m.start, m.end),
    ),
    true,
  );
}

function emptyCmFindState(): CmFindState {
  return {
    options: EMPTY_CM_OPTIONS,
    matches: [],
    activeIndex: -1,
    error: null,
    decorations: Decoration.none,
  };
}

const cmFindField = StateField.define<CmFindState>({
  create: () => emptyCmFindState(),
  update(prev, tr) {
    let next = prev;
    let needsRecompute = tr.docChanged && Boolean(prev.options.query);
    let forceReset = false;

    for (const ef of tr.effects) {
      if (!ef.is(cmFindEffect)) continue;
      const meta = ef.value;
      if (meta.type === 'clear') {
        return emptyCmFindState();
      }
      if (meta.type === 'set') {
        const changed =
          meta.options.query !== next.options.query ||
          meta.options.caseSensitive !== next.options.caseSensitive ||
          meta.options.regex !== next.options.regex;
        next = { ...next, options: meta.options };
        needsRecompute = true;
        forceReset = Boolean(meta.resetIndex || changed || next.activeIndex < 0);
      } else if (meta.type === 'step') {
        if (next.matches.length > 0) {
          const idx =
            (next.activeIndex + meta.delta + next.matches.length) % next.matches.length;
          next = {
            ...next,
            activeIndex: idx,
            decorations: buildCmDecorations(next.matches, idx),
          };
        }
      }
    }

    if (needsRecompute) {
      if (!next.options.query) {
        return emptyCmFindState();
      }
      const { matches, error } = findTextMatches(tr.state.doc.toString(), next.options);
      const activeIndex =
        matches.length === 0
          ? -1
          : forceReset || next.activeIndex < 0
            ? 0
            : Math.max(0, Math.min(next.activeIndex, matches.length - 1));
      return {
        options: next.options,
        matches,
        activeIndex,
        error,
        decorations: buildCmDecorations(matches, activeIndex),
      };
    }

    return next;
  },
  provide: (field) => EditorView.decorations.from(field, (s) => s.decorations),
});

export const SourceEditor = forwardRef<SourceEditorHandle, SourceEditorProps>(function SourceEditor(
  {
    docId,
    value,
    scrollToLine,
    onChange,
    onScrolled,
    onNotify,
    onSearchStateChange,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onNotifyRef = useRef(onNotify);
  const onSearchStateChangeRef = useRef(onSearchStateChange);
  const externalValueRef = useRef(value);
  const composingRef = useRef(false);
  const lastFindSigRef = useRef(`${EMPTY_FIND_STATE.total}:${EMPTY_FIND_STATE.activeIndex}:`);

  const [selBar, setSelBar] = useState<{
    visible: boolean;
    from: number;
    to: number;
    text: string;
    top: number;
    left: number;
  }>({ visible: false, from: 0, to: 0, text: '', top: 0, left: 0 });
  const [aiPopoverOpen, setAiPopoverOpen] = useState(false);

  onChangeRef.current = onChange;
  onNotifyRef.current = onNotify;
  onSearchStateChangeRef.current = onSearchStateChange;
  externalValueRef.current = value;

  const emitFindState = (view: EditorView) => {
    const st = view.state.field(cmFindField, false);
    if (!st) return;
    const sig = `${st.matches.length}:${st.activeIndex}:${st.error ?? ''}`;
    if (sig !== lastFindSigRef.current) {
      lastFindSigRef.current = sig;
      onSearchStateChangeRef.current?.({
        total: st.matches.length,
        activeIndex: st.activeIndex,
        error: st.error,
      });
    }
  };

  const scrollActiveIntoView = (view: EditorView) => {
    const st = view.state.field(cmFindField, false);
    if (!st || st.activeIndex < 0) return;
    const active = st.matches[st.activeIndex];
    if (!active) return;
    view.dispatch({
      effects: EditorView.scrollIntoView(active.start, { y: 'center' }),
    });
  };

  useImperativeHandle(ref, () => ({
    getSelectedSingleLineText() {
      const view = viewRef.current;
      if (!view) return '';
      const sel = view.state.selection.main;
      if (sel.empty) return '';
      const text = view.state.doc.sliceString(sel.from, sel.to);
      if (text.includes('\n') || text.length > 80) return '';
      return text;
    },
    setSearch(options, resetIndex = false) {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: cmFindEffect.of({ type: 'set', options, resetIndex }),
      });
      emitFindState(view);
      if (resetIndex) {
        scrollActiveIntoView(view);
      }
    },
    findNext() {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: cmFindEffect.of({ type: 'step', delta: 1 }) });
      emitFindState(view);
      scrollActiveIntoView(view);
    },
    findPrev() {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: cmFindEffect.of({ type: 'step', delta: -1 }) });
      emitFindState(view);
      scrollActiveIntoView(view);
    },
    replaceCurrent(replacement: string) {
      const view = viewRef.current;
      if (!view) return false;
      const st = view.state.field(cmFindField, false);
      if (!st || st.matches.length === 0 || st.activeIndex < 0) return false;
      const target = st.matches[st.activeIndex];
      if (!target) return false;
      const slice = view.state.doc.sliceString(target.start, target.end);
      const nextText = computeReplacementText(slice, replacement, st.options);
      view.dispatch({
        changes: { from: target.start, to: target.end, insert: nextText },
      });
      emitFindState(view);
      scrollActiveIntoView(view);
      return true;
    },
    replaceAll(replacement: string) {
      const view = viewRef.current;
      if (!view) return 0;
      const st = view.state.field(cmFindField, false);
      if (!st || st.matches.length === 0) return 0;
      const docStr = view.state.doc.toString();
      const changes = st.matches.map((m) => ({
        from: m.start,
        to: m.end,
        insert: computeReplacementText(docStr.slice(m.start, m.end), replacement, st.options),
      }));
      view.dispatch({ changes });
      emitFindState(view);
      return st.matches.length;
    },
    clearSearch() {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: cmFindEffect.of({ type: 'clear' }) });
      emitFindState(view);
    },
  }));

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const theme = EditorView.theme({
      '&': {
        height: '100%',
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        fontSize: '14px',
      },
      '.cm-scroller': {
        fontFamily: 'var(--font-mono-win)',
        lineHeight: '1.7',
        padding: '16px 0',
      },
      '.cm-content': {
        maxWidth: '860px',
        padding: '0 20px',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg-sidebar)',
        color: 'var(--text-muted)',
        borderRight: '1px solid var(--border-subtle)',
        paddingRight: '6px',
      },
      '.cm-activeLine': {
        backgroundColor: 'var(--bg-hover)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'var(--bg-hover)',
        color: 'var(--text-primary)',
      },
      '.cm-cursor': {
        borderLeftColor: 'var(--accent-primary)',
      },
    });

    const state = EditorState.create({
      doc: externalValueRef.current,
      extensions: [
        lineNumbers(),
        history(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        EditorView.lineWrapping,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        cmFindField,
        theme,
        EditorView.domEventHandlers({
          compositionstart: () => {
            composingRef.current = true;
            return false;
          },
          compositionend: (_event, view) => {
            composingRef.current = false;
            onChangeRef.current(view.state.doc.toString());
            return false;
          },
          paste: (event, view) => {
            const rawText = event.clipboardData?.getData('text/plain') || '';
            if (!rawText || !rawText.includes('\t')) return false;
            // 若当前光标位于 ``` 代码块内部，保持原样粘贴不转表格
            const pos = view.state.selection.main.from;
            const before = view.state.doc.sliceString(0, pos);
            const fenceCount = (before.match(/^```/gm) || []).length;
            if (fenceCount % 2 === 1) return false;

            const mdTable = tryConvertTsvToMarkdownTable(rawText);
            if (!mdTable) return false;
            event.preventDefault();
            const sel = view.state.selection.main;
            view.dispatch({
              changes: { from: sel.from, to: sel.to, insert: `\n${mdTable}\n` },
            });
            onNotifyRef.current?.('已将粘贴的表格数据自动转换为对齐的 Markdown 表格');
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !composingRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.docChanged || update.transactions.some((tr) => tr.effects.some((ef) => ef.is(cmFindEffect)))) {
            emitFindState(update.view);
          }
          if (update.selectionSet || update.docChanged) {
            const main = update.state.selection.main;
            if (!main.empty && main.to - main.from >= 2) {
              const text = update.state.doc.sliceString(main.from, main.to);
              const coords = update.view.coordsAtPos(main.from);
              if (coords && text.trim().length > 0) {
                setSelBar({
                  visible: true,
                  from: main.from,
                  to: main.to,
                  text,
                  top: Math.max(52, coords.top - 38),
                  left: Math.max(16, Math.min(window.innerWidth - 160, coords.left)),
                });
                return;
              }
            }
            setSelBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [docId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !scrollToLine) return;
    const clampedLine = Math.max(1, Math.min(scrollToLine, view.state.doc.lines));
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    onScrolled();
  }, [scrollToLine, onScrolled]);

  return (
    <div className="relative h-full w-full">
      <div ref={hostRef} className="h-full w-full font-editor-mono" />

      {selBar.visible && !aiPopoverOpen && (
        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            setAiPopoverOpen(true);
          }}
          className="fixed z-40 px-2.5 py-1 rounded-lg border shadow-lg flex items-center gap-1 text-xs font-medium cursor-pointer hover:opacity-90 no-print"
          style={{
            top: selBar.top,
            left: selBar.left,
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--accent-primary)',
            color: 'var(--accent-primary)',
          }}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>AI 润色</span>
        </button>
      )}

      <InlineAiPopover
        open={aiPopoverOpen}
        selectedText={selBar.text}
        anchorTop={selBar.top + 34}
        anchorLeft={selBar.left}
        onReplaceSelection={(md) => {
          const view = viewRef.current;
          if (!view) return;
          view.dispatch({
            changes: { from: selBar.from, to: selBar.to, insert: md },
          });
        }}
        onInsertBelow={(md) => {
          const view = viewRef.current;
          if (!view) return;
          view.dispatch({
            changes: { from: selBar.to, to: selBar.to, insert: `\n\n${md}` },
          });
        }}
        onClose={() => setAiPopoverOpen(false)}
        onNotify={(msg) => onNotify?.(msg)}
      />
    </div>
  );
});

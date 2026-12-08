import { useEffect, useRef, useState } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { Sparkles } from 'lucide-react';
import { InlineAiPopover } from '@/components/InlineAiPopover';
import { tryConvertTsvToMarkdownTable } from '@/core/markdown/smartPaste';

interface SourceEditorProps {
  docId: string;
  value: string;
  scrollToLine: number | null;
  onChange: (nextValue: string) => void;
  onScrolled: () => void;
  onNotify?: (msg: string) => void;
}

export function SourceEditor({
  docId,
  value,
  scrollToLine,
  onChange,
  onScrolled,
  onNotify,
}: SourceEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onNotifyRef = useRef(onNotify);
  const externalValueRef = useRef(value);
  const composingRef = useRef(false);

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
  externalValueRef.current = value;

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
}

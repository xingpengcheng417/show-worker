import { useEffect, useRef } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Replace,
  ReplaceAll,
  X,
} from 'lucide-react';

export interface FindReplaceBarProps {
  open: boolean;
  query: string;
  replacement: string;
  caseSensitive: boolean;
  regex: boolean;
  replaceExpanded: boolean;
  focusSignal: number;
  total: number;
  activeIndex: number;
  error: string | null;
  onQueryChange: (value: string) => void;
  onReplacementChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleRegex: () => void;
  onToggleReplaceExpanded: () => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export function FindReplaceBar({
  open,
  query,
  replacement,
  caseSensitive,
  regex,
  replaceExpanded,
  focusSignal,
  total,
  activeIndex,
  error,
  onQueryChange,
  onReplacementChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onToggleReplaceExpanded,
  onFindNext,
  onFindPrev,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: FindReplaceBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [open, focusSignal]);

  if (!open) return null;

  const countLabel = error
    ? '无效'
    : !query
      ? ''
      : total === 0
        ? '无结果'
        : `${activeIndex + 1} / ${total}`;

  return (
    <div
      className="absolute top-2 right-4 z-30 w-[332px] max-w-[calc(100%-24px)] rounded-xl border shadow-lg p-1.5 text-xs no-print"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-primary)',
      }}
      role="dialog"
      aria-label="文档内查找与替换"
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onToggleReplaceExpanded}
          className="p-1 rounded hover:opacity-80 cursor-pointer shrink-0"
          style={{ color: 'var(--text-muted)' }}
          title={replaceExpanded ? '收起替换栏' : '展开替换栏 (Ctrl+H)'}
          aria-label="切换替换栏"
        >
          {replaceExpanded ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </button>

        <div
          className="flex-1 flex items-center gap-1 px-2 py-1 rounded-lg border min-w-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: error ? '#ef4444' : 'var(--border-subtle)',
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) onFindPrev();
                else onFindNext();
              }
            }}
            placeholder="查找内容..."
            className="flex-1 min-w-0 bg-transparent text-xs focus:outline-none"
            aria-label="查找内容"
          />

          <button
            type="button"
            onClick={onToggleCaseSensitive}
            className="px-1.5 py-0.5 rounded text-[10px] font-editor-mono font-semibold cursor-pointer shrink-0"
            style={{
              backgroundColor: caseSensitive ? 'var(--accent-soft)' : 'transparent',
              color: caseSensitive ? 'var(--accent-primary)' : 'var(--text-muted)',
            }}
            title="区分大小写"
            aria-pressed={caseSensitive}
          >
            Aa
          </button>

          <button
            type="button"
            onClick={onToggleRegex}
            className="px-1.5 py-0.5 rounded text-[10px] font-editor-mono font-semibold cursor-pointer shrink-0"
            style={{
              backgroundColor: regex ? 'var(--accent-soft)' : 'transparent',
              color: regex ? 'var(--accent-primary)' : 'var(--text-muted)',
            }}
            title="使用正则表达式"
            aria-pressed={regex}
          >
            .*
          </button>
        </div>

        <span
          className="min-w-[42px] text-right font-editor-mono text-[10px] shrink-0"
          style={{ color: error ? '#ef4444' : 'var(--text-muted)' }}
          title={error ?? undefined}
        >
          {countLabel}
        </span>

        <button
          type="button"
          onClick={onFindPrev}
          disabled={total === 0}
          className="p-1 rounded hover:opacity-80 disabled:opacity-35 cursor-pointer shrink-0"
          style={{ color: 'var(--text-muted)' }}
          title="上一处 (Shift+Enter)"
          aria-label="上一处"
        >
          <ChevronUp className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onFindNext}
          disabled={total === 0}
          className="p-1 rounded hover:opacity-80 disabled:opacity-35 cursor-pointer shrink-0"
          style={{ color: 'var(--text-muted)' }}
          title="下一处 (Enter)"
          aria-label="下一处"
        >
          <ChevronDown className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded hover:opacity-80 cursor-pointer shrink-0"
          style={{ color: 'var(--text-muted)' }}
          title="关闭 (Esc)"
          aria-label="关闭查找替换栏"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && (
        <div className="mt-1 px-6 text-[10px] text-red-500 truncate" title={error}>
          {error}
        </div>
      )}

      {replaceExpanded && (
        <div className="flex items-center gap-1 mt-1.5 pl-6">
          <input
            type="text"
            value={replacement}
            onChange={(e) => onReplacementChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                onReplaceCurrent();
              }
            }}
            placeholder="替换为..."
            className="flex-1 min-w-0 px-2 py-1 rounded-lg border bg-transparent text-xs focus:outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
            }}
            aria-label="替换为"
          />

          <button
            type="button"
            onClick={onReplaceCurrent}
            disabled={total === 0 || Boolean(error)}
            className="px-2 py-1 rounded-lg border flex items-center gap-1 text-[11px] hover:opacity-85 disabled:opacity-35 cursor-pointer shrink-0"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
            }}
            title="替换当前命中 (Enter)"
          >
            <Replace className="w-3 h-3" />
            <span>替换</span>
          </button>

          <button
            type="button"
            onClick={onReplaceAll}
            disabled={total === 0 || Boolean(error)}
            className="px-2 py-1 rounded-lg flex items-center gap-1 text-[11px] font-medium hover:opacity-90 disabled:opacity-35 cursor-pointer shrink-0"
            style={{
              backgroundColor: 'var(--accent-primary)',
              color: 'var(--accent-fg)',
            }}
            title="全部替换（支持 Ctrl+Z 撤销）"
          >
            <ReplaceAll className="w-3 h-3" />
            <span>全部替换</span>
          </button>
        </div>
      )}
    </div>
  );
}

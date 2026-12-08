import { useEffect, useMemo, useRef, useState } from 'react';
import { Columns2, FileText, Search, X } from 'lucide-react';
import { fuzzyScoreFile } from '@/core/markdown/smartPaste';
import type { FileNode, RecentItem } from '@/core/models';

interface FlatFileItem {
  uri: string;
  name: string;
  relativePath: string;
  modifiedAt: number;
}

function flattenMarkdownTree(nodes: FileNode[], out: FlatFileItem[] = []): FlatFileItem[] {
  for (const node of nodes) {
    if (node.kind === 'file' && /\.(md|markdown|mdx)$/i.test(node.name)) {
      out.push({
        uri: node.uri,
        name: node.name,
        relativePath: node.relativePath,
        modifiedAt: node.modifiedAt,
      });
    }
    if (node.children) {
      flattenMarkdownTree(node.children, out);
    }
  }
  return out;
}

interface QuickOpenModalProps {
  open: boolean;
  tree: FileNode[];
  recentItems: RecentItem[];
  activeUri?: string;
  onClose: () => void;
  onOpenFile: (uri: string) => void;
  onOpenFileInSplit: (uri: string) => void;
}

export function QuickOpenModal({
  open,
  tree,
  recentItems,
  activeUri,
  onClose,
  onOpenFile,
  onOpenFileInSplit,
}: QuickOpenModalProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  const allFiles = useMemo(() => flattenMarkdownTree(tree), [tree]);

  const recentBoostMap = useMemo(() => {
    const map = new Map<string, number>();
    recentItems.forEach((item, idx) => {
      map.set(item.uri, Math.max(0, 50 - idx * 3));
    });
    return map;
  }, [recentItems]);

  const filtered = useMemo(() => {
    const q = query.trim();
    const scored = allFiles
      .map((f) => {
        const baseScore = fuzzyScoreFile(q, f.name, f.relativePath);
        if (baseScore < 0) return null;
        const boost = !q ? (recentBoostMap.get(f.uri) ?? 0) : 0;
        return { file: f, score: baseScore + boost };
      })
      .filter((item): item is { file: FlatFileItem; score: number } => item !== null);

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.file.modifiedAt - a.file.modifiedAt ||
        a.file.name.localeCompare(b.file.name),
    );
    return scored.slice(0, 30).map((s) => s.file);
  }, [allFiles, query, recentBoostMap]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev + 1) % filtered.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length,
      );
      return;
    }
    if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (e.ctrlKey || e.metaKey) {
        onOpenFileInSplit(target.uri);
      } else {
        onOpenFile(target.uri);
      }
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center pt-[12vh] bg-black/40 p-4 no-print"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-2xl border shadow-2xl overflow-hidden text-xs"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div
          className="px-3.5 py-2.5 border-b flex items-center gap-2.5"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入文件名或路径秒跳（Enter 打开 · Ctrl+Enter 在右侧分屏打开）..."
            className="flex-1 bg-transparent text-sm focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:opacity-75 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto thin-scroll p-1.5 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center" style={{ color: 'var(--text-muted)' }}>
              未匹配到对应的 Markdown 文档
            </div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === activeIndex;
              const isCurrent = item.uri === activeUri;
              return (
                <div
                  key={item.uri}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onOpenFile(item.uri);
                    onClose();
                  }}
                  className="px-3 py-2 rounded-xl flex items-center justify-between gap-2 cursor-pointer"
                  style={
                    selected
                      ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-primary)' }
                      : undefined
                  }
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium truncate flex items-center gap-1.5">
                        <span>{item.name}</span>
                        {isCurrent && (
                          <span className="text-[10px] opacity-75 font-normal">（当前）</span>
                        )}
                      </div>
                      <div
                        className="text-[10px] font-editor-mono truncate"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {item.relativePath}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenFileInSplit(item.uri);
                      onClose();
                    }}
                    className="px-2 py-1 rounded border text-[10px] flex items-center gap-1 shrink-0 cursor-pointer hover:opacity-85"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-primary)',
                    }}
                    title="在右侧分屏对照打开"
                  >
                    <Columns2 className="w-3 h-3" />
                    <span>分屏</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

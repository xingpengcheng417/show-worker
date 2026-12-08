import { useCallback, useEffect, useRef, useState } from 'react';
import { NotebookPen, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type { QuickMemoEntry } from '@/core/models';
import {
  addQuickMemo,
  deleteQuickMemo,
  formatLocalDate,
  listQuickMemos,
} from '@/services/daily/dailyService';

const LAST_MEMO_PROJECT_KEY = 'showworker:last-memo-project:v1';
const RECENT_MEMO_PROJECTS_KEY = 'showworker:recent-memo-projects:v1';

function loadRecentProjects(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_MEMO_PROJECTS_KEY);
    if (!raw) return ['HES2', 'AMI'];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0
      ? parsed.map((s) => String(s).trim()).filter(Boolean)
      : ['HES2', 'AMI'];
  } catch {
    return ['HES2', 'AMI'];
  }
}

interface QuickMemoModalProps {
  open: boolean;
  workspaceRoot?: string;
  onClose: () => void;
  onOpenDailyReport: () => void;
  onNotify: (msg: string) => void;
}

export function QuickMemoModal({
  open,
  workspaceRoot,
  onClose,
  onOpenDailyReport,
  onNotify,
}: QuickMemoModalProps) {
  const [date, setDate] = useState(() => formatLocalDate(new Date()));
  const [projectName, setProjectName] = useState(
    () => localStorage.getItem(LAST_MEMO_PROJECT_KEY) || 'HES2',
  );
  const [recentProjects, setRecentProjects] = useState<string[]>(loadRecentProjects);
  const [content, setContent] = useState('');
  const [entries, setEntries] = useState<QuickMemoEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const loadEntries = useCallback(async () => {
    if (!workspaceRoot) return;
    setLoading(true);
    try {
      const list = await listQuickMemos(workspaceRoot, date);
      setEntries(list);
    } catch (err) {
      onNotify(`读取速记失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [date, onNotify, workspaceRoot]);

  useEffect(() => {
    if (!open) return;
    void loadEntries();
    setTimeout(() => inputRef.current?.focus(), 30);
  }, [open, loadEntries]);

  if (!open) return null;

  const handleAdd = async () => {
    if (!workspaceRoot) {
      onNotify('请先打开本地工作区文件夹后再记录速记');
      return;
    }
    const trimmed = content.trim();
    if (!trimmed) return;
    const proj = projectName.trim() || '通用 / 未归类';

    try {
      const updated = await addQuickMemo({
        workspaceRoot,
        date,
        projectName: proj,
        content: trimmed,
      });
      setEntries(updated);
      setContent('');
      localStorage.setItem(LAST_MEMO_PROJECT_KEY, proj);
      const nextRecent = [
        proj,
        ...recentProjects.filter((p) => p.toLowerCase() !== proj.toLowerCase()),
      ].slice(0, 6);
      setRecentProjects(nextRecent);
      localStorage.setItem(RECENT_MEMO_PROJECTS_KEY, JSON.stringify(nextRecent));
      onNotify(`已记入今日速记（${proj}），生成日报时将按最高优先级自动融合`);
      inputRef.current?.focus();
    } catch (err) {
      onNotify(`添加速记失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDelete = async (entryId: string) => {
    if (!workspaceRoot) return;
    try {
      const updated = await deleteQuickMemo(workspaceRoot, date, entryId);
      setEntries(updated);
    } catch (err) {
      onNotify(`删除速记失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4 no-print"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-2xl border shadow-2xl overflow-hidden text-xs flex flex-col max-h-[84vh]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <div
          className="px-4 py-3 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <div className="flex items-center gap-2">
            <NotebookPen className="w-4 h-4 text-amber-500" />
            <div>
              <div className="font-semibold text-sm">今日工作速记（线下会议 / 排查结论）</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                随手记一句话落盘至 daily/quick-notes/，生成日报时作为最高优先级事实自动并入项目
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:opacity-75 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto thin-scroll">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="px-2 py-1 rounded-lg border text-xs"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-subtle)',
              }}
            />

            <input
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="归属项目名（如 HES2）"
              className="w-36 px-2.5 py-1 rounded-lg border text-xs font-medium"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-subtle)',
              }}
            />

            <div className="flex flex-wrap items-center gap-1">
              {recentProjects.map((proj) => (
                <button
                  key={proj}
                  type="button"
                  onClick={() => setProjectName(proj)}
                  className="px-2 py-0.5 rounded-full border text-[10px] cursor-pointer hover:opacity-85"
                  style={
                    projectName.trim().toLowerCase() === proj.toLowerCase()
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent-primary)',
                          color: 'var(--accent-primary)',
                        }
                      : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                  }
                >
                  {proj}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAdd();
                }
              }}
              placeholder="输入会议结论、评审决定或线下协助事项，按 Enter 直接记录..."
              className="flex-1 px-3 py-2 rounded-xl border text-xs focus:outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-subtle)',
              }}
            />
            <button
              type="button"
              onClick={() => void handleAdd()}
              disabled={!content.trim()}
              className="flex items-center gap-1 px-3.5 py-2 rounded-xl font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45 shrink-0"
              style={{
                backgroundColor: 'var(--accent-primary)',
                color: 'var(--accent-fg)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>记一条</span>
            </button>
          </div>

          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
              <span>
                {date} 已记录（{entries.length} 条）{loading ? ' · 读取中...' : ''}
              </span>
              <span className="font-editor-mono text-[10px]">Ctrl+Shift+M 随时唤起</span>
            </div>

            {entries.length === 0 ? (
              <div
                className="rounded-xl border border-dashed py-6 text-center"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                当日暂无手工速记，线下开会或临时沟通结论可随手记在这里
              </div>
            ) : (
              <div className="space-y-1.5 max-h-60 overflow-y-auto thin-scroll">
                {entries.map((item) => (
                  <div
                    key={item.id}
                    className="px-3 py-2 rounded-xl border flex items-start justify-between gap-2"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-editor-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {item.time}
                        </span>
                        <span
                          className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                          style={{
                            backgroundColor: 'rgba(245, 158, 11, 0.15)',
                            color: '#d97706',
                          }}
                        >
                          {item.projectName}
                        </span>
                      </div>
                      <div className="leading-relaxed break-words">{item.content}</div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleDelete(item.id)}
                      className="p-1 rounded hover:text-red-500 cursor-pointer shrink-0"
                      style={{ color: 'var(--text-muted)' }}
                      title="删除此条速记"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div
          className="px-4 py-2.5 border-t flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            落盘文件：daily/quick-notes/{date}-速记.md
          </span>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenDailyReport();
            }}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg font-medium cursor-pointer hover:opacity-85"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-primary)',
            }}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>去 AI 日报工作台汇总</span>
          </button>
        </div>
      </div>
    </div>
  );
}

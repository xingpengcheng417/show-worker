import { useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  ClipboardCopy,
  Code2,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Focus,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Maximize2,
  Minimize2,
  Minus,
  NotebookPen,
  PanelLeft,
  Plus,
  Printer,
  Save,
  Send,
  Share2,
  Sparkles,
  Type,
  X,
} from 'lucide-react';
import type { DocumentSession, PlatformKind, ThemeId, Workspace } from '@/core/models';
import { isApplePlatform } from '@/core/shortcuts/keymap';
import { windowControls } from '@/services/platform';

interface TitleBarProps {
  platform: PlatformKind;
  workspace: Workspace | null;
  session: DocumentSession | null;
  theme: ThemeId;
  focusMode: boolean;
  typewriterMode: boolean;
  onToggleSidebar: () => void;
  onOpenWorkspace: () => void;
  onToggleSlashMenu: () => void;
  onToggleViewMode: () => void;
  onSave: () => void;
  onCopyImPlain: () => void;
  onCopyRich: () => void;
  onExportPdf: () => void;
  onExportPng: () => void;
  onExportHtml: () => void;
  onOpenImPublish: () => void;
  onToggleFocus: () => void;
  onToggleTypewriter: () => void;
  onChangeTheme: (theme: ThemeId) => void;
  onOpenQuickMemo: () => void;
  onOpenInsights: () => void;
  onOpenDailyReport: () => void;
  onOpenAbout: () => void;
}

export function TitleBar({
  platform,
  workspace,
  session,
  theme,
  focusMode,
  typewriterMode,
  onToggleSidebar,
  onOpenWorkspace,
  onToggleSlashMenu,
  onToggleViewMode,
  onSave,
  onCopyImPlain,
  onCopyRich,
  onExportPdf,
  onExportPng,
  onExportHtml,
  onOpenImPublish,
  onToggleFocus,
  onToggleTypewriter,
  onChangeTheme,
  onOpenQuickMemo,
  onOpenInsights,
  onOpenDailyReport,
  onOpenAbout,
}: TitleBarProps) {
  const isApple = isApplePlatform(platform);
  const isWindows = platform === 'windows' || platform === 'web';
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const shareMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isWindows) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;

    void windowControls
      .isMaximized()
      .then((maximized) => {
        if (!disposed) setIsMaximized(maximized);
      })
      .catch(() => undefined);

    void windowControls
      .onMaximizedChange((maximized) => {
        if (!disposed) setIsMaximized(maximized);
      })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          cleanup = unlisten;
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [isWindows]);

  useEffect(() => {
    if (!shareMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (shareMenuRef.current && !shareMenuRef.current.contains(e.target as Node)) {
        setShareMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShareMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [shareMenuOpen]);

  return (
    <header
      data-tauri-drag-region
      className="h-10 shrink-0 px-3 flex items-center justify-between border-b select-none gap-2 no-print"
      style={{
        backgroundColor: 'var(--bg-sidebar)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      {/* 左侧：macOS 交通灯避让区 / Windows 应用标志 + 侧栏切换 + 文件标题 */}
      <div className="flex items-center gap-2 min-w-0">
        {platform === 'macos' && (
          <div className="w-[68px] shrink-0" aria-hidden="true" />
        )}

        {!isApple && (
          <div className="hidden sm:flex items-center gap-1.5 pr-1 shrink-0">
            <span
              className="w-5 h-5 rounded-md flex items-center justify-center text-xs font-bold"
              style={{
                backgroundColor: 'var(--accent-primary)',
                color: 'var(--accent-fg)',
              }}
            >
              S
            </span>
            <span className="text-xs font-semibold tracking-tight">ShowWorker</span>
          </div>
        )}

        <button
          type="button"
          onClick={onToggleSidebar}
          className="p-1.5 rounded-md hover:opacity-80 cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          title="展开/收起侧边栏"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={onOpenWorkspace}
          className="hidden sm:flex items-center gap-1 px-2 py-1 rounded-md text-xs hover:opacity-80 cursor-pointer"
          style={{ color: 'var(--text-muted)', backgroundColor: 'var(--bg-hover)' }}
          title="打开本地文件夹工作区"
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span className="max-w-[120px] truncate">{workspace?.name || '工作区'}</span>
        </button>

        {session && (
          <div className="flex items-center gap-1.5 min-w-0 text-xs">
            <span style={{ color: 'var(--text-muted)' }} className="hidden sm:inline">/</span>
            <span className="font-semibold truncate">{session.fileName}</span>
            {session.isDirty && (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: 'var(--accent-primary)' }}
                title="有未保存更改"
              />
            )}
          </div>
        )}
      </div>

      {/* 右侧：编辑器动作与 Windows 三键 */}
      <div className="flex items-center gap-1 shrink-0">
        {session && (
          <>
            <button
              type="button"
              onClick={onToggleSlashMenu}
              className="hidden sm:flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium border cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
              title="插入块 (/)"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>插入</span>
            </button>

            <button
              type="button"
              onClick={onToggleFocus}
              className="hidden md:flex items-center gap-1 px-2 py-1 rounded-md text-xs cursor-pointer"
              style={
                focusMode
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-primary)' }
                  : { color: 'var(--text-muted)' }
              }
              title="专注模式"
            >
              <Focus className="w-3.5 h-3.5" />
              <span>专注</span>
            </button>

            <button
              type="button"
              onClick={onToggleTypewriter}
              className="hidden lg:flex items-center gap-1 px-2 py-1 rounded-md text-xs cursor-pointer"
              style={
                typewriterMode
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-primary)' }
                  : { color: 'var(--text-muted)' }
              }
              title="打字机居中滚动"
            >
              <Type className="w-3.5 h-3.5" />
              <span>打字机</span>
            </button>

            <button
              type="button"
              onClick={onToggleViewMode}
              className="flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-code)',
                color: 'var(--text-primary)',
              }}
              title="切换所见即所得 / 源码模式"
            >
              {session.viewMode === 'wysiwyg' ? (
                <>
                  <Code2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">源码</span>
                </>
              ) : (
                <>
                  <Eye className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">预览</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenImPublish}
              className="hidden sm:flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium border cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
                backgroundColor: 'var(--bg-canvas)',
              }}
              title="一键投递当前文档到企业微信 / 飞书 / 钉钉 / 日报系统"
            >
              <Send className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
              <span className="hidden lg:inline">投递</span>
            </button>

            <div ref={shareMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShareMenuOpen((v) => !v)}
                className="flex items-center gap-1 px-2 py-1 rounded-md text-xs border cursor-pointer hover:opacity-85"
                style={{
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                  backgroundColor: shareMenuOpen ? 'var(--bg-hover)' : 'transparent',
                }}
                title="复制汇报纯文本 / 富文本，或导出 PDF / 长图 / HTML"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">导出/分享</span>
                <ChevronDown className="w-3 h-3 opacity-70" />
              </button>

              {shareMenuOpen && (
                <div
                  className="absolute right-0 mt-1.5 w-64 rounded-xl border shadow-xl p-1.5 z-50 text-xs"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onCopyImPlain();
                    }}
                    className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                    style={{ backgroundColor: 'var(--bg-hover)' }}
                  >
                    <ClipboardCopy className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                    <div className="min-w-0">
                      <div className="font-medium">复制 IM 汇报纯文本</div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        自动去符号编号，适直粘微信/企微/飞书
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onCopyRich();
                    }}
                    className="w-full mt-0.5 px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <div className="min-w-0">
                      <div className="font-medium">复制富文本格式</div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        保留排版，适直粘飞书文档 / Word / 邮件
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onOpenImPublish();
                    }}
                    className="w-full mt-0.5 px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                  >
                    <Send className="w-3.5 h-3.5 shrink-0 text-emerald-500" />
                    <div className="min-w-0">
                      <div className="font-medium">投递到办公 IM / 日报系统...</div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        企微 / 飞书卡片 / 钉钉 / 自定义接口
                      </div>
                    </div>
                  </button>

                  <div
                    className="my-1 border-t"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />

                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onExportPdf();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                  >
                    <Printer className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <span>导出高颜值 PDF（打印排版）</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onExportPng();
                    }}
                    className="w-full mt-0.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                  >
                    <ImageIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <span>导出高清知识卡片长图（PNG）</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShareMenuOpen(false);
                      onExportHtml();
                    }}
                    className="w-full mt-0.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 text-left cursor-pointer hover:opacity-85"
                  >
                    <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <span>导出独立 HTML 网页</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onSave}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer hover:opacity-90"
              style={{
                backgroundColor: 'var(--accent-primary)',
                color: 'var(--accent-fg)',
              }}
              title="保存文件"
            >
              <Save className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">保存</span>
            </button>
          </>
        )}

        <select
          value={theme}
          onChange={(e) => onChangeTheme(e.target.value as ThemeId)}
          aria-label="切换主题"
          className="ml-1 px-2 py-1 rounded-md text-xs border focus:outline-none cursor-pointer"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            color: 'var(--text-primary)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <option value="paper-light">纸感浅</option>
          <option value="warm-sepia">羊皮纸</option>
          <option value="night-slate">深夜黑</option>
          <option value="system">跟随系统</option>
        </select>

        <button
          type="button"
          onClick={onOpenQuickMemo}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium border cursor-pointer hover:opacity-85"
          style={{
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-primary)',
            backgroundColor: 'var(--bg-canvas)',
          }}
          title="随手记录线下会议/排查结论（Ctrl+Shift+M），生成日报时作为最高优事实自动融合"
        >
          <NotebookPen className="w-3.5 h-3.5 text-amber-500" />
          <span className="hidden lg:inline">速记</span>
        </button>

        <button
          type="button"
          onClick={onOpenInsights}
          className="hidden sm:flex items-center gap-1 px-2 py-1 rounded-md text-xs border cursor-pointer hover:opacity-85"
          style={{
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-primary)',
            backgroundColor: 'var(--bg-canvas)',
          }}
          title="打开研发打卡日历热力图（一键补写漏写日报）与项目精力分布看板"
        >
          <BarChart3 className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
          <span className="hidden xl:inline">看板</span>
        </button>

        <button
          type="button"
          onClick={onOpenDailyReport}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium cursor-pointer hover:opacity-85"
          style={{
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent-primary)',
          }}
          title="拉取 Antigravity / Codex / Claude / Git 记录、合成周报并一键投递"
        >
          <FileText className="hidden" />
          <Sparkles className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">AI 日报</span>
        </button>

        <button
          type="button"
          onClick={onOpenAbout}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs cursor-pointer hover:opacity-80"
          style={{ color: 'var(--text-muted)', backgroundColor: 'var(--bg-hover)' }}
          title="关于 ShowWorker"
        >
          <Info className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">关于</span>
        </button>

        {isWindows && (
          <div
            className="hidden md:flex items-center ml-1 pl-2 border-l"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            <button
              type="button"
              onClick={() => void windowControls.minimize()}
              className="w-8 h-7 flex items-center justify-center rounded hover:opacity-80 cursor-pointer"
              title="最小化"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                void windowControls.toggleMaximize().then(async () => {
                  try {
                    setIsMaximized(await windowControls.isMaximized());
                  } catch {
                    // ignore
                  }
                });
              }}
              className="w-8 h-7 flex items-center justify-center rounded hover:opacity-80 cursor-pointer"
              title={isMaximized ? '向下还原' : '最大化'}
              aria-label={isMaximized ? '向下还原' : '最大化'}
            >
              {isMaximized ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={() => void windowControls.close()}
              className="w-8 h-7 flex items-center justify-center rounded hover:text-red-500 cursor-pointer"
              title="关闭"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowLeftRight, Bell, Code2, Eye, X } from 'lucide-react';
import { extractFrontmatter } from '@/core/markdown/frontmatter';
import { isModKey } from '@/core/shortcuts/keymap';
import { EMPTY_FIND_STATE, type EditorFindState } from '@/core/markdown/docSearch';
import { MilkdownEditor, type MilkdownEditorHandle } from '@/editor/wysiwyg/MilkdownEditor';
import { SourceEditor, type SourceEditorHandle } from '@/editor/source/SourceEditor';
import { useEditorStore } from '@/services/store/useEditorStore';
import { FindReplaceBar } from './components/FindReplaceBar';
import { FrontmatterCard } from './components/FrontmatterCard';
import { MobileToolbar, type QuickActionType } from './components/MobileToolbar';
import { RichPreviewPanel } from './components/RichPreviewPanel';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { TabBar } from './components/TabBar';
import { TitleBar } from './components/TitleBar';
import { UpdateModal } from './components/UpdateModal';
import { AboutModal } from './components/AboutModal';
import { DailyReportModal } from './components/DailyReportModal';
import { ImPublishModal } from './components/ImPublishModal';
import { QuickOpenModal } from './components/QuickOpenModal';
import { QuickMemoModal } from './components/QuickMemoModal';
import { InsightsModal } from './components/InsightsModal';
import type {
  DailyReminderPayload,
  IncomingDailyReport,
  WorkspaceFsChangeBatch,
} from './core/models';
import {
  copyAsImPlainText,
  copyAsRichDocument,
  exportDocumentAsLongPng,
  exportDocumentAsPdf,
} from './services/export/exportService';
import { isTauriRuntime } from './services/platform';
import { shouldPromptUpdate } from './services/updater/updateService';

const SLASH_SNIPPETS: { label: string; desc: string; snippet: string }[] = [
  { label: '二级标题', desc: '## 章节标题', snippet: '\n## 新章节\n' },
  { label: '任务清单', desc: '- [ ] 待办事项', snippet: '\n- [ ] 待办事项\n' },
  { label: '引用块', desc: '> 重点摘录', snippet: '\n> 在这里输入引用内容\n' },
  {
    label: 'GFM 表格',
    desc: '插入 3 列标准表格',
    snippet: '\n| 列 A | 列 B | 列 C |\n| :--- | :---: | ---: |\n| 内容 1 | 状态 | 100 |\n',
  },
  {
    label: '代码块',
    desc: '```typescript',
    snippet: '\n```typescript\nconsole.log("ShowWorker");\n```\n',
  },
  {
    label: 'KaTeX 公式块',
    desc: '$$ ... $$',
    snippet: '\n$$\na^2 + b^2 = c^2\n$$\n',
  },
  {
    label: 'Mermaid 流程图',
    desc: '```mermaid',
    snippet: '\n```mermaid\nflowchart LR\n  A["开始"] --> B["完成"]\n```\n',
  },
];

export function App() {
  const store = useEditorStore();
  const [aboutModalOpen, setAboutModalOpen] = useState(false);
  const [dailyModalOpen, setDailyModalOpen] = useState(false);
  const [quickOpenModalOpen, setQuickOpenModalOpen] = useState(false);
  const [quickMemoModalOpen, setQuickMemoModalOpen] = useState(false);
  const [insightsModalOpen, setInsightsModalOpen] = useState(false);
  const [memoVersion, setMemoVersion] = useState(0);
  const [backfillDate, setBackfillDate] = useState<string | null>(null);
  const [reminderBanner, setReminderBanner] = useState<DailyReminderPayload | null>(null);
  const [splitViewMode, setSplitViewMode] = useState<'wysiwyg' | 'source'>('wysiwyg');
  const [incomingDailyReport, setIncomingDailyReport] = useState<IncomingDailyReport | null>(null);
  const [gptSyncVersion, setGptSyncVersion] = useState(0);
  const [imPublishState, setImPublishState] = useState<{
    open: boolean;
    markdown: string;
    fileName?: string;
    dateLabel?: string;
  }>({ open: false, markdown: '' });
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findReplacement, setFindReplacement] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findReplaceExpanded, setFindReplaceExpanded] = useState(false);
  const [findFocusSignal, setFindFocusSignal] = useState(0);
  const [findState, setFindState] = useState<EditorFindState>(EMPTY_FIND_STATE);
  const wysiwygRef = useRef<MilkdownEditorHandle | null>(null);
  const sourceRef = useRef<SourceEditorHandle | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const splitScrollRef = useRef<HTMLDivElement | null>(null);

  const getActiveFindHandle = () =>
    store.session?.viewMode === 'source' ? sourceRef.current : wysiwygRef.current;

  useEffect(() => {
    void store.bootstrap();
  }, [store]);

  // 桌面端启动 3 秒后静默自动检测更新
  useEffect(() => {
    if (!store.isBootstrapped || !isTauriRuntime || !store.settings.autoCheckUpdates) {
      return;
    }
    const timer = setTimeout(() => {
      void store.checkForUpdates({ silent: true });
    }, 3000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.isBootstrapped]);

  // 桌面端监听系统外部打开事件（macOS Finder）与资源管理器拖入 .md 文件
  useEffect(() => {
    if (!isTauriRuntime) return;
    let disposed = false;
    let unlistenOpen: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;
    let unlistenGptSync: (() => void) | undefined;
    let unlistenDailyReport: (() => void) | undefined;
    let unlistenTrayMemo: (() => void) | undefined;
    let unlistenTrayDaily: (() => void) | undefined;
    let unlistenTrayInsights: (() => void) | undefined;
    let unlistenDailyReminder: (() => void) | undefined;
    let unlistenFsChanged: (() => void) | undefined;

    listen<string>('showworker://open-file', (event) => {
      if (event.payload) {
        void store.openExternalFile(event.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenOpen = fn;
    });

    listen<{ syncedCount: number }>('showworker://daily-gpt-synced', (event) => {
      setGptSyncVersion((v) => v + 1);
      store.notify(`已从浏览器插件同步 ${event.payload?.syncedCount ?? 0} 条 ChatGPT 对话`);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenGptSync = fn;
    });

    listen<IncomingDailyReport>('showworker://daily-report-received', (event) => {
      if (event.payload?.markdown) {
        setIncomingDailyReport(event.payload);
        setDailyModalOpen(true);
        const srcUrl = (event.payload.sourceUrl ?? '').toLowerCase();
        const srcName =
          srcUrl.includes('chatgpt.com') || srcUrl.includes('openai.com') ? 'ChatGPT' : 'Gemini';
        store.notify(
          event.payload.autoSave
            ? `已收到网页端 ${srcName} 日报，正在自动保存并打开...`
            : `已收到网页端 ${srcName} 回传的日报，请核对后保存`,
        );
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDailyReport = fn;
    });

    listen('showworker://open-quick-memo', () => {
      setQuickMemoModalOpen(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenTrayMemo = fn;
    });

    listen('showworker://open-daily-modal', () => {
      setDailyModalOpen(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenTrayDaily = fn;
    });

    listen('showworker://open-insights-modal', () => {
      setInsightsModalOpen(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenTrayInsights = fn;
    });

    listen<DailyReminderPayload>('showworker://daily-reminder-triggered', (event) => {
      if (event.payload) {
        setReminderBanner(event.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDailyReminder = fn;
    });

    listen<WorkspaceFsChangeBatch>('showworker://workspace-fs-changed', (event) => {
      if (event.payload) {
        void store.handleWorkspaceFsChange(event.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenFsChanged = fn;
    });

    getCurrentWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type === 'drop') {
          const mdPath = event.payload.paths.find((p) =>
            /\.(md|markdown|mdx)$/i.test(p),
          );
          if (mdPath) {
            void store.openExternalFile(mdPath);
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenDrop = fn;
      });

    return () => {
      disposed = true;
      unlistenOpen?.();
      unlistenDrop?.();
      unlistenGptSync?.();
      unlistenDailyReport?.();
      unlistenTrayMemo?.();
      unlistenTrayDaily?.();
      unlistenTrayInsights?.();
      unlistenDailyReminder?.();
      unlistenFsChanged?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全局快捷键：Mod+/ 切换模式，Mod+S 保存，Mod+\ 切换侧栏，Mod+P 快跳，Mod+F/H 文档内查找替换，Mod+Shift+M 速记，Mod+W 关标签，Mod+Shift+F 全工作区搜索
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isModKey(e, store.platform)) return;
      const lower = e.key.toLowerCase();
      if (e.key === '/') {
        e.preventDefault();
        store.toggleViewMode();
      } else if (lower === 's' && !e.shiftKey) {
        e.preventDefault();
        void store.saveDocument(true);
      } else if (e.key === '\\') {
        e.preventDefault();
        store.toggleSidebar();
      } else if (!e.shiftKey && lower === 'p') {
        e.preventDefault();
        setQuickOpenModalOpen(true);
      } else if (!e.shiftKey && lower === 'f') {
        if (!store.session) return;
        e.preventDefault();
        const selected = getActiveFindHandle()?.getSelectedSingleLineText() ?? '';
        if (selected) {
          setFindQuery(selected);
        }
        setFindReplaceExpanded(false);
        setFindOpen(true);
        setFindFocusSignal((n) => n + 1);
      } else if (!e.shiftKey && lower === 'h') {
        if (!store.session) return;
        e.preventDefault();
        const selected = getActiveFindHandle()?.getSelectedSingleLineText() ?? '';
        if (selected) {
          setFindQuery(selected);
        }
        setFindReplaceExpanded(true);
        setFindOpen(true);
        setFindFocusSignal((n) => n + 1);
      } else if (e.shiftKey && lower === 'm') {
        e.preventDefault();
        setQuickMemoModalOpen(true);
      } else if (!e.shiftKey && lower === 'w') {
        if (store.session) {
          e.preventDefault();
          void store.closeTab(store.session.uri);
        }
      } else if (e.shiftKey && lower === 'f') {
        e.preventDefault();
        store.setSidebarTab('search');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store]);

  // 同步当前文档内查找条件至激活编辑器（兼容 WYSIWYG <-> 源码切换与标签切换）
  useEffect(() => {
    const options = {
      query: findQuery,
      caseSensitive: findCaseSensitive,
      regex: findRegex,
    };
    if (!findOpen || !findQuery) {
      wysiwygRef.current?.clearSearch();
      sourceRef.current?.clearSearch();
      setFindState(EMPTY_FIND_STATE);
      return;
    }
    const timer = setTimeout(() => {
      const handle =
        store.session?.viewMode === 'source' ? sourceRef.current : wysiwygRef.current;
      handle?.setSearch(options, true);
    }, store.session?.viewMode === 'wysiwyg' ? 120 : 10);
    return () => clearTimeout(timer);
  }, [
    findOpen,
    findQuery,
    findCaseSensitive,
    findRegex,
    store.session?.docId,
    store.session?.viewMode,
  ]);

  const { body } = useMemo(() => {
    if (!store.session) return { body: '' };
    return extractFrontmatter(store.session.currentContent);
  }, [store.session]);

  const { body: splitBody } = useMemo(() => {
    if (!store.splitSession) return { body: '' };
    return extractFrontmatter(store.splitSession.currentContent);
  }, [store.splitSession]);

  const isDarkTheme = useMemo(() => {
    if (store.settings.theme === 'night-slate') return true;
    if (store.settings.theme === 'system' && typeof window !== 'undefined') {
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
    }
    return false;
  }, [store.settings.theme]);

  const handleMobileAction = (action: QuickActionType) => {
    if (action === 'toggleSource') {
      store.toggleViewMode();
      return;
    }
    const map: Record<Exclude<QuickActionType, 'toggleSource'>, string> = {
      h2: '\n## 标题\n',
      bold: '**重点**',
      code: '`code`',
      task: '\n- [ ] 待办事项\n',
      table: '\n| 列 1 | 列 2 |\n| :--- | :--- |\n| 值 1 | 值 2 |\n',
      math: '\n$$\nE = mc^2\n$$\n',
    };
    if (store.session?.viewMode === 'wysiwyg') {
      wysiwygRef.current?.insertMarkdownBlock(map[action]);
    } else if (store.session) {
      store.updateFullContent(`${store.session.currentContent}\n${map[action]}`);
    }
  };

  return (
    <div
      data-theme={store.settings.theme}
      data-platform={store.platform}
      className="h-screen w-screen flex flex-col overflow-hidden print-expand"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <TitleBar
        platform={store.platform}
        workspace={store.workspace}
        session={store.session}
        theme={store.settings.theme}
        focusMode={store.focusMode}
        typewriterMode={store.typewriterMode}
        onToggleSidebar={() => store.toggleSidebar()}
        onOpenWorkspace={() => void store.openWorkspace()}
        onToggleSlashMenu={() => store.setSlashMenuOpen(!store.slashMenuOpen)}
        onToggleViewMode={() => store.toggleViewMode()}
        onSave={() => void store.saveDocument(true)}
        onCopyImPlain={() => {
          if (!store.session) return;
          void copyAsImPlainText(store.session.currentContent)
            .then(({ charCount }) => {
              store.notify(`已复制 IM 汇报纯文本（${charCount} 字），可直接粘贴到微信 / 企微 / 飞书`);
            })
            .catch((err) => {
              store.notify(`复制失败：${err instanceof Error ? err.message : String(err)}`);
            });
        }}
        onCopyRich={() => {
          if (!store.session) return;
          const html = wysiwygRef.current?.getRenderedHtml() ?? '';
          void copyAsRichDocument(store.session.currentContent, html)
            .then(() => {
              store.notify('已复制富文本格式，可直接粘贴到飞书文档 / Word / 邮件');
            })
            .catch((err) => {
              store.notify(`复制富文本失败：${err instanceof Error ? err.message : String(err)}`);
            });
        }}
        onExportPdf={() => {
          if (!store.session) return;
          void exportDocumentAsPdf(async () => {
            if (store.session?.viewMode === 'source') {
              store.toggleViewMode('wysiwyg');
            }
          });
        }}
        onExportPng={() => {
          if (!store.session) return;
          store.notify('正在渲染高清分享长图...');
          const html = wysiwygRef.current?.getRenderedHtml() ?? '';
          void exportDocumentAsLongPng({
            fileName: store.session.fileName,
            markdown: store.session.currentContent,
            renderedHtml: html,
            theme: store.settings.theme,
          })
            .then((savedPath) => {
              store.notify(`已导出高清长图：${savedPath}`);
            })
            .catch((err) => {
              store.notify(`导出长图失败：${err instanceof Error ? err.message : String(err)}`);
            });
        }}
        onExportHtml={() => {
          const html = wysiwygRef.current?.getRenderedHtml() ?? '';
          void store.exportHtml(html);
        }}
        onOpenImPublish={() => {
          if (!store.session) return;
          setImPublishState({
            open: true,
            markdown: store.session.currentContent,
            fileName: store.session.fileName,
          });
        }}
        onToggleFocus={() => store.toggleFocusMode()}
        onToggleTypewriter={() => store.toggleTypewriterMode()}
        onChangeTheme={(theme) => store.setTheme(theme)}
        onOpenQuickMemo={() => setQuickMemoModalOpen(true)}
        onOpenInsights={() => setInsightsModalOpen(true)}
        onOpenDailyReport={() => setDailyModalOpen(true)}
        onOpenAbout={() => setAboutModalOpen(true)}
      />

      {reminderBanner && (
        <div
          className="px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-2 border-b no-print"
          style={{
            backgroundColor: 'rgba(245, 158, 11, 0.14)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Bell className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>
              下班日报提醒（{reminderBanner.date}）：今日已采集{' '}
              <strong>{reminderBanner.projectCount}</strong> 个项目、
              <strong>{reminderBanner.recordCount}</strong> 条工作记录，是否现在一键生成今日日报？
            </span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setBackfillDate(reminderBanner.date);
                setReminderBanner(null);
                setDailyModalOpen(true);
              }}
              className="px-2.5 py-1 rounded font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }}
            >
              立即一键生成
            </button>
            <button
              type="button"
              onClick={() => setReminderBanner(null)}
              className="px-2.5 py-1 rounded border cursor-pointer"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              稍后
            </button>
          </div>
        </div>
      )}

      {store.availableUpdate &&
        !store.updateBannerDismissed &&
        !store.updateModalOpen &&
        shouldPromptUpdate(store.availableUpdate.version, store.settings.skippedUpdateVersion) && (
          <div
            className="px-4 py-2 text-xs flex items-center justify-between border-b no-print"
            style={{
              backgroundColor: 'var(--accent-soft)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <span>
              发现 ShowWorker 新版本 <strong>v{store.availableUpdate.version}</strong>（当前 v{store.appVersion}）
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => store.setUpdateModalOpen(true)}
                className="px-2.5 py-1 rounded font-medium cursor-pointer"
                style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }}
              >
                查看更新
              </button>
              <button
                type="button"
                onClick={() => store.dismissUpdateBanner()}
                className="px-2.5 py-1 rounded border cursor-pointer"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                稍后
              </button>
            </div>
          </div>
        )}

      {/* 崩溃恢复与外部修改冲突提醒条 */}
      {store.pendingRecovery && (
        <div
          className="px-4 py-2 text-xs flex items-center justify-between border-b no-print"
          style={{
            backgroundColor: 'var(--accent-soft)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <span>检测到上次异常退出前的未保存草稿，是否恢复？</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => store.applyRecoverySnapshot()}
              className="px-2.5 py-1 rounded font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }}
            >
              恢复草稿
            </button>
            <button
              type="button"
              onClick={() => store.dismissRecoverySnapshot()}
              className="px-2.5 py-1 rounded border cursor-pointer"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {store.session?.syncConflict === 'external_modified' && (
        <div
          className="px-4 py-2 text-xs flex items-center justify-between border-b bg-amber-500/15 no-print"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <span>磁盘上的文件已被外部程序修改，是否重新加载？</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void store.resolveExternalConflict('reload')}
              className="px-2.5 py-1 rounded font-medium bg-amber-600 text-white cursor-pointer"
            >
              重新加载磁盘版本
            </button>
            <button
              type="button"
              onClick={() => void store.resolveExternalConflict('keep')}
              className="px-2.5 py-1 rounded border cursor-pointer"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              保留当前并覆盖保存
            </button>
          </div>
        </div>
      )}

      {store.session?.syncConflict === 'external_deleted' && (
        <div
          className="px-4 py-2 text-xs flex items-center justify-between border-b bg-red-500/15 no-print"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <span>磁盘上的该文件已被外部删除或移动，是否重新写回磁盘？</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void store.resolveExternalConflict('keep')}
              className="px-2.5 py-1 rounded font-medium bg-red-600 text-white cursor-pointer"
            >
              重新保存到磁盘
            </button>
            <button
              type="button"
              onClick={() => {
                if (store.session) {
                  void store.closeTab(store.session.uri);
                }
              }}
              className="px-2.5 py-1 rounded border cursor-pointer"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              关闭此标签
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 flex min-h-0 relative overflow-hidden print-expand">
        <Sidebar
          visible={store.machineState.sidebarVisible}
          activeTab={store.machineState.activeSidebarTab}
          tree={store.tree}
          activeDocUri={store.session?.uri}
          activeDocDirty={store.session?.isDirty ?? false}
          outline={store.outline}
          searchQuery={store.searchQuery}
          searchResults={store.searchResults}
          onCloseMobile={() => {
            if (store.platform === 'ios') {
              store.toggleSidebar(false);
            }
          }}
          onChangeTab={(tab) => store.setSidebarTab(tab)}
          onSelectFile={(uri, line) => void store.openDocument(uri, line)}
          onCreateFile={(name) => void store.createDocument(name)}
          onRenameFile={(uri, newName) => void store.renameNode(uri, newName)}
          onDeleteFile={(uri) => void store.deleteNode(uri)}
          onSelectOutline={(line) => store.requestScrollToLine(line)}
          onSearch={(q) => void store.searchWorkspace(q)}
        />

        {/* 主画布区域 */}
        <main className="flex-1 flex flex-col min-w-0 relative overflow-hidden print-expand">
          <TabBar
            tabs={store.openTabs}
            activeUri={store.session?.uri}
            splitUri={store.splitSession?.uri}
            onSelectTab={(uri) => void store.openDocument(uri)}
            onCloseTab={(uri) => void store.closeTab(uri)}
            onCloseOthers={(keepUri) => void store.closeOtherTabs(keepUri)}
            onOpenSplit={(uri) => void store.openInSplitView(uri)}
            onSwapSplit={() => store.swapSplitPanes()}
            onCloseSplit={() => store.closeSplitView()}
            onOpenQuickSearch={() => setQuickOpenModalOpen(true)}
          />

          {!store.session ? (
            <div
              className="flex-1 flex flex-col items-center justify-center p-6 text-center text-sm"
              style={{ color: 'var(--text-muted)' }}
            >
              <p className="font-medium text-base mb-2" style={{ color: 'var(--text-primary)' }}>
                欢迎使用 ShowWorker
              </p>
              <p>请在左侧选择或新建一篇 Markdown 文档，或按 Ctrl+P 快速跳转已有文档。</p>
            </div>
          ) : (
            <div
              className={
                store.splitSession
                  ? 'flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x print-expand'
                  : 'flex-1 min-h-0 flex flex-col print-expand'
              }
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {/* 左侧主编辑区 */}
              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden print-expand">
                <FindReplaceBar
                  open={findOpen}
                  query={findQuery}
                  replacement={findReplacement}
                  caseSensitive={findCaseSensitive}
                  regex={findRegex}
                  replaceExpanded={findReplaceExpanded}
                  focusSignal={findFocusSignal}
                  total={findState.total}
                  activeIndex={findState.activeIndex}
                  error={findState.error}
                  onQueryChange={setFindQuery}
                  onReplacementChange={setFindReplacement}
                  onToggleCaseSensitive={() => setFindCaseSensitive((v) => !v)}
                  onToggleRegex={() => setFindRegex((v) => !v)}
                  onToggleReplaceExpanded={() => setFindReplaceExpanded((v) => !v)}
                  onFindNext={() => getActiveFindHandle()?.findNext()}
                  onFindPrev={() => getActiveFindHandle()?.findPrev()}
                  onReplaceCurrent={() => {
                    getActiveFindHandle()?.replaceCurrent(findReplacement);
                  }}
                  onReplaceAll={() => {
                    const count = getActiveFindHandle()?.replaceAll(findReplacement) ?? 0;
                    if (count > 0) {
                      store.notify(`已替换 ${count} 处匹配项（支持 Ctrl+Z 撤销）`);
                    }
                  }}
                  onClose={() => {
                    setFindOpen(false);
                    wysiwygRef.current?.clearSearch();
                    sourceRef.current?.clearSearch();
                    setFindState(EMPTY_FIND_STATE);
                  }}
                />
                {store.session.viewMode === 'wysiwyg' ? (
                  <div
                    ref={canvasScrollRef}
                    className={`flex-1 overflow-y-auto thin-scroll px-3 sm:px-6 print-expand ${
                      store.focusMode ? 'focus-mode-active' : ''
                    }`}
                  >
                    <FrontmatterCard
                      frontmatterRaw={store.session.frontmatterRaw}
                      onChange={(nextFm) => store.updateFrontmatter(nextFm)}
                    />

                    <MilkdownEditor
                      ref={wysiwygRef}
                      docId={store.session.docId}
                      assetDocId={store.session.docId}
                      markdown={body}
                      isDark={isDarkTheme}
                      typewriterMode={store.typewriterMode}
                      scrollContainerRef={canvasScrollRef}
                      scrollToLine={store.pendingScrollLine}
                      onScrolled={() => store.requestScrollToLine(null)}
                      onChange={(nextBody) => store.updateBodyContent(nextBody)}
                      onOpenSlashMenu={() => store.setSlashMenuOpen(true)}
                      onSaveImage={(fileName, b64) => store.saveImageAsset(fileName, b64)}
                      onNotify={(msg) => store.notify(msg)}
                      onSearchStateChange={setFindState}
                    />

                    <RichPreviewPanel
                      blocks={store.richBlocks.filter((b) => b.kind === 'math')}
                      isDark={isDarkTheme}
                    />
                  </div>
                ) : (
                  <div className="flex-1 min-h-0">
                    <SourceEditor
                      ref={sourceRef}
                      docId={store.session.docId}
                      value={store.session.currentContent}
                      scrollToLine={store.pendingScrollLine}
                      onScrolled={() => store.requestScrollToLine(null)}
                      onChange={(nextFull) => store.updateFullContent(nextFull)}
                      onNotify={(msg) => store.notify(msg)}
                      onSearchStateChange={setFindState}
                    />
                  </div>
                )}
              </div>

              {/* 右侧分屏对照编辑区 */}
              {store.splitSession && (
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden no-print">
                  <div
                    className="h-7 px-3 border-b flex items-center justify-between gap-2 text-[11px] shrink-0"
                    style={{
                      backgroundColor: 'var(--bg-code)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent-primary)',
                        }}
                      >
                        分屏对照
                      </span>
                      <span className="font-medium truncate">
                        {store.splitSession.fileName}
                      </span>
                      {store.splitSession.isDirty && (
                        <span
                          className="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: 'var(--accent-primary)' }}
                          title="未保存修改"
                        />
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          setSplitViewMode((m) => (m === 'wysiwyg' ? 'source' : 'wysiwyg'))
                        }
                        className="flex items-center gap-1 px-2 py-0.5 rounded hover:opacity-85 cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                        title="切换右侧分屏源码 / 所见即所得视图"
                      >
                        {splitViewMode === 'wysiwyg' ? (
                          <>
                            <Code2 className="w-3 h-3" />
                            <span>源码</span>
                          </>
                        ) : (
                          <>
                            <Eye className="w-3 h-3" />
                            <span>预览</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => store.swapSplitPanes()}
                        className="p-1 rounded hover:opacity-85 cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                        title="主副分屏互换"
                      >
                        <ArrowLeftRight className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => store.closeSplitView()}
                        className="p-1 rounded hover:opacity-85 cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                        title="关闭分屏对照"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {splitViewMode === 'wysiwyg' ? (
                    <div
                      ref={splitScrollRef}
                      className="flex-1 overflow-y-auto thin-scroll px-3 sm:px-5"
                    >
                      <MilkdownEditor
                        docId={`${store.splitSession.docId}_split`}
                        assetDocId={store.splitSession.docId}
                        markdown={splitBody}
                        isDark={isDarkTheme}
                        typewriterMode={false}
                        scrollContainerRef={splitScrollRef}
                        scrollToLine={null}
                        onScrolled={() => {}}
                        onChange={(nextBody) => store.updateSplitBodyContent(nextBody)}
                        onOpenSlashMenu={() => {}}
                        onSaveImage={(fileName, b64) => store.saveImageAsset(fileName, b64)}
                        onNotify={(msg) => store.notify(msg)}
                      />
                    </div>
                  ) : (
                    <div className="flex-1 min-h-0">
                      <SourceEditor
                        docId={`${store.splitSession.docId}_split`}
                        value={store.splitSession.currentContent}
                        scrollToLine={null}
                        onScrolled={() => {}}
                        onChange={(nextFull) => store.updateSplitFullContent(nextFull)}
                        onNotify={(msg) => store.notify(msg)}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 斜杠命令菜单 */}
          {store.slashMenuOpen && (
            <div
              className="absolute top-3 right-4 z-40 w-64 rounded-xl border shadow-xl p-1.5 text-xs no-print"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div
                className="px-2.5 py-1.5 flex items-center justify-between font-semibold"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>插入 Markdown 块</span>
                <button
                  type="button"
                  onClick={() => store.setSlashMenuOpen(false)}
                  className="cursor-pointer hover:opacity-75"
                >
                  ✕
                </button>
              </div>
              <div className="space-y-0.5 mt-1">
                {SLASH_SNIPPETS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => {
                      if (store.session?.viewMode === 'wysiwyg') {
                        wysiwygRef.current?.insertMarkdownBlock(item.snippet);
                      } else if (store.session) {
                        store.updateFullContent(`${store.session.currentContent}\n${item.snippet}`);
                      }
                      store.setSlashMenuOpen(false);
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg cursor-pointer flex items-center justify-between hover:opacity-85"
                    style={{ backgroundColor: 'var(--bg-hover)' }}
                  >
                    <span className="font-medium">{item.label}</span>
                    <span className="font-editor-mono" style={{ color: 'var(--text-muted)' }}>
                      {item.desc}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Toast 反馈 */}
          {store.toastMessage && (
            <div
              className="absolute bottom-4 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-full text-xs font-medium shadow-md no-print"
              style={{
                backgroundColor: 'var(--text-primary)',
                color: 'var(--bg-canvas)',
              }}
            >
              {store.toastMessage}
            </div>
          )}
        </main>
      </div>

      {/* 桌面状态栏 / 移动端快捷符号条 */}
      <div className="hidden md:block no-print">
        <StatusBar
          session={store.session}
          platform={store.platform}
          appVersion={store.appVersion}
          updateStatus={store.updateStatus}
          availableUpdate={store.availableUpdate}
          onSave={() => void store.saveDocument(true)}
          onToggleEol={() => store.toggleEol()}
          onOpenUpdateModal={() => {
            store.setUpdateModalOpen(true);
            if (store.updateStatus === 'idle' || store.updateStatus === 'up-to-date' || store.updateStatus === 'error') {
              void store.checkForUpdates({ silent: false });
            }
          }}
        />
      </div>

      {store.session && (
        <div className="no-print">
          <MobileToolbar
            viewMode={store.session.viewMode}
            onAction={handleMobileAction}
          />
        </div>
      )}

      <UpdateModal
        open={store.updateModalOpen}
        appVersion={store.appVersion}
        status={store.updateStatus}
        updateInfo={store.availableUpdate}
        progress={store.updateProgress}
        errorMessage={store.updateError}
        autoCheckUpdates={store.settings.autoCheckUpdates}
        onClose={() => store.setUpdateModalOpen(false)}
        onCheckNow={() => void store.checkForUpdates({ silent: false })}
        onInstall={() => void store.installAvailableUpdate()}
        onSkipVersion={() => store.skipAvailableUpdate()}
        onToggleAutoCheck={() => store.toggleAutoCheckUpdates()}
      />

      <AboutModal
        open={aboutModalOpen}
        appVersion={store.appVersion}
        onClose={() => setAboutModalOpen(false)}
        onCheckUpdates={() => void store.checkForUpdates({ silent: false })}
      />

      <DailyReportModal
        open={dailyModalOpen}
        workspaceRoot={store.workspace?.rootUri}
        incomingReport={incomingDailyReport}
        gptSyncVersion={gptSyncVersion}
        memoVersion={memoVersion}
        backfillDate={backfillDate}
        onConsumedBackfillDate={() => setBackfillDate(null)}
        onOpenQuickMemo={() => setQuickMemoModalOpen(true)}
        onOpenInsights={() => setInsightsModalOpen(true)}
        onClose={() => setDailyModalOpen(false)}
        onClearIncomingReport={() => setIncomingDailyReport(null)}
        onSavedReport={async (filePath) => {
          await store.refreshTree();
          await store.openDocument(filePath);
        }}
        onOpenImPublish={(markdown, dateLabel, isWeekly) => {
          setImPublishState({
            open: true,
            markdown,
            fileName: `${dateLabel}-${isWeekly ? '周期总结' : '日报'}.md`,
            dateLabel,
          });
        }}
        onNotify={(msg) => store.notify(msg)}
      />

      <QuickOpenModal
        open={quickOpenModalOpen}
        tree={store.tree}
        recentItems={store.machineState.recentItems}
        activeUri={store.session?.uri}
        onClose={() => setQuickOpenModalOpen(false)}
        onOpenFile={(uri) => void store.openDocument(uri)}
        onOpenFileInSplit={(uri) => void store.openInSplitView(uri)}
      />

      <QuickMemoModal
        open={quickMemoModalOpen}
        workspaceRoot={store.workspace?.rootUri}
        onClose={() => {
          setQuickMemoModalOpen(false);
          setMemoVersion((v) => v + 1);
          void store.refreshTree();
        }}
        onOpenDailyReport={() => {
          setQuickMemoModalOpen(false);
          setMemoVersion((v) => v + 1);
          setDailyModalOpen(true);
        }}
        onNotify={(msg) => store.notify(msg)}
      />

      <InsightsModal
        open={insightsModalOpen}
        workspaceRoot={store.workspace?.rootUri}
        onClose={() => setInsightsModalOpen(false)}
        onOpenReportFile={(filePath) => {
          setInsightsModalOpen(false);
          void store.openDocument(filePath);
        }}
        onBackfillDate={(date) => {
          setInsightsModalOpen(false);
          setBackfillDate(date);
          setDailyModalOpen(true);
        }}
        onNotify={(msg) => store.notify(msg)}
      />

      <ImPublishModal
        open={imPublishState.open}
        markdown={imPublishState.markdown}
        fileName={imPublishState.fileName}
        dateLabel={imPublishState.dateLabel}
        onClose={() => setImPublishState((prev) => ({ ...prev, open: false }))}
        onNotify={(msg) => store.notify(msg)}
      />
    </div>
  );
}

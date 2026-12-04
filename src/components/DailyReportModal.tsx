import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ClipboardCopy,
  ClipboardPaste,
  ExternalLink,
  FileJson,
  FolderOpen,
  Pencil,
  Plug,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ConversationSource,
  DailyBridgeInfo,
  DailyConversation,
  DailyPromptResult,
  DailyRedactionConfig,
  DailyTemplateId,
  IncomingDailyReport,
  SourceScanStat,
} from '@/core/models';
import {
  addManualGptNote,
  buildDailyPrompt,
  deleteGptSession,
  formatDateRangeLabel,
  getDailyBridgeInfo,
  getPresetDateRange,
  groupConversationsByProject,
  importGptExportDialog,
  openExtensionFolder,
  openWebUrl,
  queueGeminiPrompt,
  saveDailyReport,
  scanDailyConversations,
  type DatePreset,
} from '@/services/daily/dailyService';

const REDACTION_PREFS_KEY = 'showworker:daily-redaction:v1';
const PROJECT_OVERRIDES_KEY = 'showworker:daily-project-overrides:v1';

interface DailyReportModalProps {
  open: boolean;
  workspaceRoot?: string;
  incomingReport: IncomingDailyReport | null;
  gptSyncVersion: number;
  onClose: () => void;
  onClearIncomingReport: () => void;
  onSavedReport: (filePath: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

const DEFAULT_REDACTION: DailyRedactionConfig = {
  enabled: true,
  maskSecrets: true,
  maskInternalIps: true,
  maskContacts: true,
  customKeywords: [],
};

function loadSavedRedaction(): DailyRedactionConfig {
  try {
    const raw = localStorage.getItem(REDACTION_PREFS_KEY);
    if (!raw) return DEFAULT_REDACTION;
    return { ...DEFAULT_REDACTION, ...(JSON.parse(raw) as Partial<DailyRedactionConfig>) };
  } catch {
    return DEFAULT_REDACTION;
  }
}

function loadProjectOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PROJECT_OVERRIDES_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function sourceBadgeStyle(source: ConversationSource): { label: string; bg: string; color: string } {
  if (source === 'antigravity') {
    return { label: '反重力', bg: 'rgba(37, 99, 235, 0.14)', color: '#2563eb' };
  }
  if (source === 'codex') {
    return { label: 'Codex', bg: 'rgba(124, 58, 237, 0.14)', color: '#7c3aed' };
  }
  return { label: 'ChatGPT', bg: 'rgba(16, 163, 127, 0.14)', color: '#0f9d76' };
}

export function DailyReportModal({
  open,
  workspaceRoot,
  incomingReport,
  gptSyncVersion,
  onClose,
  onClearIncomingReport,
  onSavedReport,
  onNotify,
}: DailyReportModalProps) {
  const initialToday = useMemo(() => getPresetDateRange('today'), []);
  const [startDate, setStartDate] = useState(initialToday.startDate);
  const [endDate, setEndDate] = useState(initialToday.endDate);
  const [activePreset, setActivePreset] = useState<DatePreset | 'custom'>('today');
  const [enabledSources, setEnabledSources] = useState<Record<ConversationSource, boolean>>({
    antigravity: true,
    codex: true,
    chatgpt: true,
  });

  const [scanning, setScanning] = useState(false);
  const [conversations, setConversations] = useState<DailyConversation[]>([]);
  const [scanStats, setScanStats] = useState<SourceScanStat[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [projectOverrides, setProjectOverrides] = useState<Record<string, string>>(loadProjectOverrides);
  const [editingProjectConvId, setEditingProjectConvId] = useState<string | null>(null);
  const [editingProjectValue, setEditingProjectValue] = useState('');

  const [templateId, setTemplateId] = useState<DailyTemplateId>('project_bullets');
  const [maxChars, setMaxChars] = useState<number>(16000);
  const [customInstruction, setCustomInstruction] = useState('');
  const [redaction, setRedaction] = useState<DailyRedactionConfig>(loadSavedRedaction);
  const [customKeywordsInput, setCustomKeywordsInput] = useState(
    () => loadSavedRedaction().customKeywords.join(', '),
  );
  const [autoSubmitGemini, setAutoSubmitGemini] = useState(false);

  const [promptResult, setPromptResult] = useState<DailyPromptResult | null>(null);
  const [promptText, setPromptText] = useState('');
  const [buildingPrompt, setBuildingPrompt] = useState(false);

  const [rightTab, setRightTab] = useState<'prompt' | 'report'>('prompt');
  const [reportDraft, setReportDraft] = useState('');
  const [savingReport, setSavingReport] = useState(false);

  const [bridgeInfo, setBridgeInfo] = useState<DailyBridgeInfo | null>(null);
  const [showBridgePanel, setShowBridgePanel] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);

  const [showManualGpt, setShowManualGpt] = useState(false);
  const [manualGptTitle, setManualGptTitle] = useState('');
  const [manualGptProject, setManualGptProject] = useState('');
  const [manualGptContent, setManualGptContent] = useState('');

  const dateLabel = useMemo(
    () => formatDateRangeLabel(startDate, endDate),
    [startDate, endDate],
  );

  const activeSourceList = useMemo<ConversationSource[]>(() => {
    const out: ConversationSource[] = [];
    if (enabledSources.antigravity) out.push('antigravity');
    if (enabledSources.codex) out.push('codex');
    if (enabledSources.chatgpt) out.push('chatgpt');
    return out;
  }, [enabledSources]);

  const groupedProjects = useMemo(
    () => groupConversationsByProject(conversations, projectOverrides),
    [conversations, projectOverrides],
  );

  const selectedConversations = useMemo(() => {
    const list: DailyConversation[] = [];
    for (const group of groupedProjects) {
      for (const conv of group.conversations) {
        if (selectedIds.has(conv.id)) {
          list.push(conv);
        }
      }
    }
    return list;
  }, [groupedProjects, selectedIds]);

  const refreshBridgeInfo = useCallback(async () => {
    try {
      const info = await getDailyBridgeInfo();
      setBridgeInfo(info);
    } catch {
      // ignore in preview mode
    }
  }, []);

  const runScan = useCallback(async () => {
    if (activeSourceList.length === 0) {
      setConversations([]);
      setScanStats([]);
      setSelectedIds(new Set());
      return;
    }
    setScanning(true);
    try {
      const res = await scanDailyConversations(startDate, endDate, activeSourceList);
      setConversations(res.conversations);
      setScanStats(res.stats);
      setSelectedIds(new Set(res.conversations.map((c) => c.id)));
    } catch (err) {
      onNotify(`扫描对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  }, [activeSourceList, endDate, onNotify, startDate]);

  useEffect(() => {
    if (!open) return;
    void refreshBridgeInfo();
    void runScan();
  }, [open, runScan, refreshBridgeInfo, gptSyncVersion]);

  useEffect(() => {
    if (!incomingReport) return;
    setReportDraft(incomingReport.markdown);
    setRightTab('report');
  }, [incomingReport]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setBuildingPrompt(true);
    const timer = setTimeout(() => {
      void buildDailyPrompt({
        dateLabel,
        templateId,
        maxChars,
        customInstruction,
        redaction,
        conversations: selectedConversations,
      })
        .then((res) => {
          if (cancelled) return;
          setPromptResult(res);
          setPromptText(res.prompt);
        })
        .catch((err) => {
          if (!cancelled) {
            onNotify(`生成 Prompt 失败：${err instanceof Error ? err.message : String(err)}`);
          }
        })
        .finally(() => {
          if (!cancelled) setBuildingPrompt(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    open,
    dateLabel,
    templateId,
    maxChars,
    customInstruction,
    redaction,
    selectedConversations,
    onNotify,
  ]);

  if (!open) return null;

  const updateRedaction = (patch: Partial<DailyRedactionConfig>) => {
    const next = { ...redaction, ...patch };
    setRedaction(next);
    localStorage.setItem(REDACTION_PREFS_KEY, JSON.stringify(next));
  };

  const applyPreset = (preset: DatePreset) => {
    const range = getPresetDateRange(preset);
    setActivePreset(preset);
    setStartDate(range.startDate);
    setEndDate(range.endDate);
  };

  const toggleConversation = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleProjectGroup = (groupConvs: DailyConversation[]) => {
    const allChecked = groupConvs.every((c) => selectedIds.has(c.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const c of groupConvs) {
        if (allChecked) next.delete(c.id);
        else next.add(c.id);
      }
      return next;
    });
  };

  const commitProjectOverride = (convId: string) => {
    const trimmed = editingProjectValue.trim();
    const next = { ...projectOverrides };
    if (trimmed) next[convId] = trimmed;
    else delete next[convId];
    setProjectOverrides(next);
    localStorage.setItem(PROJECT_OVERRIDES_KEY, JSON.stringify(next));
    setEditingProjectConvId(null);
  };

  const handleCopyPrompt = async () => {
    if (!promptText.trim()) return;
    try {
      await navigator.clipboard.writeText(promptText);
      onNotify('已复制脱敏后的日报 Prompt 到剪贴板');
    } catch {
      onNotify('剪贴板写入失败，请手动全选复制');
    }
  };

  const handleSendToGemini = async () => {
    if (!promptText.trim() || selectedConversations.length === 0) {
      onNotify('请先在左侧勾选至少一条工作对话记录');
      return;
    }
    try {
      try {
        await navigator.clipboard.writeText(promptText);
      } catch {
        // 剪贴板作为兜底，不阻塞桥接发送
      }
      await queueGeminiPrompt({
        dateLabel,
        prompt: promptText,
        autoSubmit: autoSubmitGemini,
        openBrowser: true,
      });
      await refreshBridgeInfo();
      onNotify('已推入桥接队列、复制到剪贴板并打开网页端 Gemini（已装插件将自动填入，未装可直接 Ctrl+V）');
    } catch (err) {
      onNotify(`投递失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportGptJson = async () => {
    try {
      const imported = await importGptExportDialog();
      if (imported === null) return;
      onNotify(`已从 conversations.json 导入 ${imported} 条 ChatGPT 对话`);
      await runScan();
    } catch (err) {
      onNotify(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleAddManualGpt = async () => {
    if (!manualGptContent.trim()) {
      onNotify('请粘贴从 ChatGPT 桌面端复制的对话或要点');
      return;
    }
    try {
      await addManualGptNote({
        title: manualGptTitle.trim(),
        projectName: manualGptProject.trim(),
        date: endDate,
        content: manualGptContent,
      });
      setManualGptTitle('');
      setManualGptProject('');
      setManualGptContent('');
      setShowManualGpt(false);
      onNotify('已将 ChatGPT 桌面端内容加入今日素材池');
      await runScan();
    } catch (err) {
      onNotify(`添加失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteGpt = async (sessionId: string) => {
    try {
      await deleteGptSession(sessionId);
      onNotify('已移除该条 ChatGPT 素材');
      await runScan();
    } catch (err) {
      onNotify(`移除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePasteReportFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        onNotify('剪贴板中没有文本内容');
        return;
      }
      setReportDraft(text.trim());
      setRightTab('report');
      onNotify('已从剪贴板填入日报内容');
    } catch {
      onNotify('无法直接读取剪贴板，请在下方文本框按 Ctrl+V 粘贴');
    }
  };

  const handleSaveReport = async () => {
    if (!workspaceRoot) {
      onNotify('请先在主界面打开或初始化工作区');
      return;
    }
    if (!reportDraft.trim()) {
      onNotify('请先等待插件回传或粘贴 Gemini 生成的日报 Markdown');
      return;
    }
    setSavingReport(true);
    try {
      const savedPath = await saveDailyReport(workspaceRoot, dateLabel, reportDraft);
      onClearIncomingReport();
      await onSavedReport(savedPath);
      onNotify(`日报已保存并打开：daily/${dateLabel}-日报.md`);
      onClose();
    } catch (err) {
      onNotify(`保存日报失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingReport(false);
    }
  };

  const handleCopyToken = async () => {
    if (!bridgeInfo?.token) return;
    try {
      await navigator.clipboard.writeText(bridgeInfo.token);
      setCopiedToken(true);
      onNotify('已复制桥接配对 Token，请粘贴到浏览器扩展弹窗中');
      setTimeout(() => setCopiedToken(false), 1800);
    } catch {
      onNotify('复制失败，请手动选中复制');
    }
  };

  const handleOpenExtensionFolder = async () => {
    try {
      const dir = await openExtensionFolder();
      onNotify(`已打开扩展目录：${dir}`);
    } catch (err) {
      onNotify(`打开扩展目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const statCount = (source: ConversationSource) =>
    scanStats.find((s) => s.source === source)?.count ?? 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl h-[88vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden text-xs"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div
          className="px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <div className="flex items-center gap-2">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent-primary)' }}
            >
              <Sparkles className="w-4 h-4" />
            </span>
            <div>
              <div className="font-semibold text-sm leading-tight">AI 日报工作台</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                自动拉取反重力 / Codex / ChatGPT 对话 · 本地脱敏 · 一键投递网页端 Gemini 按项目汇总
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowBridgePanel((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: showBridgePanel ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              }}
              title="配置 Chrome/Edge 伴侣扩展连接本地 ShowWorker"
            >
              <Plug
                className="w-3.5 h-3.5"
                style={{ color: bridgeInfo?.running ? '#10b981' : 'var(--text-muted)' }}
              />
              <span>
                {bridgeInfo?.running ? `浏览器桥接 :${bridgeInfo.port}` : '浏览器桥接未就绪'}
              </span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:opacity-75 cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
              aria-label="关闭 AI 日报工作台"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 伴侣扩展配对折叠面板 */}
        {showBridgePanel && (
          <div
            className="px-4 py-3 border-b text-xs space-y-2 shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                Chrome / Edge 伴侣扩展配对（一键自动填入 Gemini + 回传日报 + 同步同账号 ChatGPT 桌面端云端对话）
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleOpenExtensionFolder()}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>打开扩展文件夹</span>
                </button>
                <button
                  type="button"
                  onClick={() => void openWebUrl('https://chatgpt.com/')}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>打开 chatgpt.com 同步</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <span style={{ color: 'var(--text-muted)' }}>监听地址：</span>
                <code className="font-editor-mono px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--bg-canvas)' }}>
                  http://127.0.0.1:{bridgeInfo?.port ?? 27182}
                </code>
              </div>
              <div className="flex items-center gap-1.5">
                <span style={{ color: 'var(--text-muted)' }}>配对 Token：</span>
                <code className="font-editor-mono px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--bg-canvas)' }}>
                  {bridgeInfo?.token ? `${bridgeInfo.token.slice(0, 8)}••••••••${bridgeInfo.token.slice(-6)}` : '仅桌面端可用'}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyToken()}
                  disabled={!bridgeInfo?.token}
                  className="flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer disabled:opacity-40"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  {copiedToken ? <Check className="w-3 h-3 text-emerald-500" /> : <ClipboardCopy className="w-3 h-3" />}
                  <span>{copiedToken ? '已复制' : '复制 Token'}</span>
                </button>
              </div>
              {bridgeInfo?.lastGptSyncAt && (
                <span style={{ color: 'var(--text-muted)' }}>
                  上次 GPT 同步：{bridgeInfo.lastGptSyncAt}
                </span>
              )}
            </div>

            <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              安装方式：在 Chrome/Edge 打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code> → 开启「开发者模式」→ 点「加载已解压的扩展程序」选择上述扩展文件夹 → 点扩展图标填入上方 Token 保存即可。未安装扩展时仍可使用「一键复制 + 打开 Gemini」兜底流程。
            </div>
          </div>
        )}

        {/* 过滤工具条 */}
        <div
          className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['today', '今天'],
                ['yesterday', '昨天'],
                ['last7days', '近 7 天'],
              ] as [DatePreset, string][]
            ).map(([preset, label]) => (
              <button
                key={preset}
                type="button"
                onClick={() => applyPreset(preset)}
                className="px-2.5 py-1 rounded-md border cursor-pointer font-medium"
                style={
                  activePreset === preset
                    ? {
                        backgroundColor: 'var(--accent-primary)',
                        borderColor: 'var(--accent-primary)',
                        color: 'var(--accent-fg)',
                      }
                    : { borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }
                }
              >
                {label}
              </button>
            ))}

            <input
              type="date"
              value={startDate}
              onChange={(e) => {
                setActivePreset('custom');
                setStartDate(e.target.value);
              }}
              className="px-2 py-1 rounded-md border text-xs"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
            <span style={{ color: 'var(--text-muted)' }}>至</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => {
                setActivePreset('custom');
                setEndDate(e.target.value);
              }}
              className="px-2 py-1 rounded-md border text-xs"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(['antigravity', 'codex', 'chatgpt'] as ConversationSource[]).map((src) => {
              const badge = sourceBadgeStyle(src);
              const active = enabledSources[src];
              return (
                <button
                  key={src}
                  type="button"
                  onClick={() =>
                    setEnabledSources((prev) => ({ ...prev, [src]: !prev[src] }))
                  }
                  className="px-2.5 py-1 rounded-full border text-[11px] font-medium cursor-pointer flex items-center gap-1.5"
                  style={
                    active
                      ? { backgroundColor: badge.bg, borderColor: badge.color, color: badge.color }
                      : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)', opacity: 0.65 }
                  }
                >
                  <span>{badge.label}</span>
                  <span className="font-editor-mono">{statCount(src)}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => void runScan()}
              disabled={scanning}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85 disabled:opacity-50"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              <span>{scanning ? '拉取中...' : '刷新拉取'}</span>
            </button>
          </div>
        </div>

        {/* 主体左右分栏 */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
          {/* 左侧：按项目分组的对话素材列表 */}
          <section
            className="lg:col-span-5 border-b lg:border-b-0 lg:border-r flex flex-col min-h-0"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div
              className="px-3.5 py-2 border-b flex flex-wrap items-center justify-between gap-1.5 shrink-0"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
            >
              <div className="flex items-center gap-2">
                <span className="font-semibold">
                  对话素材（已选 {selectedIds.size}/{conversations.length}）
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set(conversations.map((c) => c.id)))}
                  className="underline cursor-pointer"
                  style={{ color: 'var(--accent-primary)' }}
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="underline cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                >
                  清空
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowManualGpt((v) => !v)}
                  className="flex items-center gap-1 px-2 py-1 rounded border cursor-pointer hover:opacity-85 text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                  title="把从 ChatGPT Windows 桌面端复制的对话粘贴加入今日素材"
                >
                  <ClipboardPaste className="w-3 h-3" />
                  <span>粘贴桌面 GPT</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleImportGptJson()}
                  className="flex items-center gap-1 px-2 py-1 rounded border cursor-pointer hover:opacity-85 text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                  title="导入 ChatGPT 官方导出的 conversations.json"
                >
                  <FileJson className="w-3 h-3" />
                  <span>导入 JSON</span>
                </button>
              </div>
            </div>

            {/* 快捷粘贴 ChatGPT 桌面端对话表单 */}
            {showManualGpt && (
              <div
                className="p-3 border-b space-y-2 shrink-0"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
              >
                <div className="font-medium flex items-center justify-between">
                  <span>快速添加 ChatGPT 桌面端对话/摘录（归入 {endDate}）</span>
                  <button
                    type="button"
                    onClick={() => setShowManualGpt(false)}
                    className="cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    ✕
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={manualGptProject}
                    onChange={(e) => setManualGptProject(e.target.value)}
                    placeholder="归属项目名（可选，自动识别）"
                    className="px-2 py-1 rounded border text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                  <input
                    type="text"
                    value={manualGptTitle}
                    onChange={(e) => setManualGptTitle(e.target.value)}
                    placeholder="主题标题（可选）"
                    className="px-2 py-1 rounded border text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>
                <textarea
                  rows={3}
                  value={manualGptContent}
                  onChange={(e) => setManualGptContent(e.target.value)}
                  placeholder="把从 ChatGPT 桌面端复制的对话内容或要点粘贴到这里..."
                  className="w-full p-2 rounded border text-xs resize-none"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => void openWebUrl('https://chatgpt.com/')}
                    className="px-2.5 py-1 rounded border cursor-pointer text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    或去 chatgpt.com 一键同步
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAddManualGpt()}
                    className="px-3 py-1 rounded font-medium cursor-pointer text-[11px]"
                    style={{
                      backgroundColor: 'var(--accent-primary)',
                      color: 'var(--accent-fg)',
                    }}
                  >
                    加入素材池
                  </button>
                </div>
              </div>
            )}

            {/* 会话列表主体 */}
            <div className="flex-1 overflow-y-auto thin-scroll p-3 space-y-3">
              {groupedProjects.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed p-5 text-center space-y-2"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                    所选日期（{dateLabel}）暂未扫描到对话记录
                  </p>
                  <p className="leading-relaxed">
                    可尝试切换「昨天 / 近 7 天」，或点击上方「粘贴桌面 GPT」/「浏览器桥接」从同账号 chatgpt.com 同步桌面端对话。
                  </p>
                  {scanStats
                    .filter((s) => s.note)
                    .map((s) => (
                      <p key={s.source} className="text-[11px]">
                        · {sourceBadgeStyle(s.source).label}：{s.note}
                      </p>
                    ))}
                </div>
              ) : (
                groupedProjects.map((group) => {
                  const allGroupChecked = group.conversations.every((c) => selectedIds.has(c.id));
                  return (
                    <div
                      key={group.projectName}
                      className="rounded-xl border overflow-hidden"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <div
                        className="px-3 py-2 border-b flex items-center justify-between gap-2"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-sidebar)',
                        }}
                      >
                        <label className="flex items-center gap-2 cursor-pointer font-semibold min-w-0">
                          <input
                            type="checkbox"
                            checked={allGroupChecked}
                            onChange={() => toggleProjectGroup(group.conversations)}
                            className="accent-blue-600 cursor-pointer"
                          />
                          <span className="truncate">{group.projectName}</span>
                        </label>
                        <span className="text-[11px] shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {group.conversations.length} 会话 · {group.totalTurns} 轮
                        </span>
                      </div>

                      <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                        {group.conversations.map((conv) => {
                          const badge = sourceBadgeStyle(conv.source);
                          const checked = selectedIds.has(conv.id);
                          const isEditing = editingProjectConvId === conv.id;

                          return (
                            <div
                              key={conv.id}
                              className="p-2.5 flex items-start gap-2 hover:opacity-95"
                              style={{
                                backgroundColor: checked ? 'var(--bg-canvas)' : 'transparent',
                                opacity: checked ? 1 : 0.65,
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleConversation(conv.id)}
                                className="mt-1 accent-blue-600 cursor-pointer shrink-0"
                              />

                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                                      style={{ backgroundColor: badge.bg, color: badge.color }}
                                    >
                                      {badge.label}
                                    </span>
                                    <span className="font-medium truncate">{conv.title}</span>
                                  </div>

                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingProjectConvId(conv.id);
                                        setEditingProjectValue(conv.projectName);
                                      }}
                                      className="p-1 rounded hover:opacity-80 cursor-pointer"
                                      style={{ color: 'var(--text-muted)' }}
                                      title="修改归属项目名称"
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </button>
                                    {conv.source === 'chatgpt' && (
                                      <button
                                        type="button"
                                        onClick={() => void handleDeleteGpt(conv.id)}
                                        className="p-1 rounded hover:text-red-500 cursor-pointer"
                                        style={{ color: 'var(--text-muted)' }}
                                        title="从本地缓存移除"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {isEditing && (
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      value={editingProjectValue}
                                      onChange={(e) => setEditingProjectValue(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') commitProjectOverride(conv.id);
                                        if (e.key === 'Escape') setEditingProjectConvId(null);
                                      }}
                                      autoFocus
                                      placeholder="输入新项目名"
                                      className="flex-1 px-2 py-0.5 rounded border text-[11px]"
                                      style={{
                                        backgroundColor: 'var(--bg-elevated)',
                                        borderColor: 'var(--accent-primary)',
                                      }}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => commitProjectOverride(conv.id)}
                                      className="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                                      style={{
                                        backgroundColor: 'var(--accent-primary)',
                                        color: 'var(--accent-fg)',
                                      }}
                                    >
                                      确定
                                    </button>
                                  </div>
                                )}

                                <div
                                  className="text-[11px] line-clamp-2 leading-relaxed"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {conv.preview || '（无摘要预览）'}
                                </div>

                                <div
                                  className="flex items-center gap-2 text-[10px] font-editor-mono"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  <span>{conv.startedAt.slice(5, 16)}</span>
                                  <span>·</span>
                                  <span>{conv.turnCount} 轮</span>
                                  <span>·</span>
                                  <span>约 {conv.charCount} 字</span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </section>

          {/* 右侧：脱敏配置、Prompt 预览与 Gemini 回填 */}
          <section className="lg:col-span-7 flex flex-col min-h-0">
            {/* 模板与脱敏控制区 */}
            <div
              className="px-4 py-2.5 border-b space-y-2 shrink-0"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={templateId}
                    onChange={(e) => setTemplateId(e.target.value as DailyTemplateId)}
                    aria-label="日报模板"
                    className="px-2 py-1 rounded-md border text-xs cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <option value="project_bullets">按项目分点日报（推荐）</option>
                    <option value="concise_standup">精简站会汇报版</option>
                    <option value="weekly_review">按项目周期周报版</option>
                  </select>

                  <select
                    value={maxChars}
                    onChange={(e) => setMaxChars(Number(e.target.value))}
                    aria-label="Prompt 字数预算"
                    className="px-2 py-1 rounded-md border text-xs cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <option value={8000}>素材预算：8,000 字</option>
                    <option value={16000}>素材预算：16,000 字</option>
                    <option value={28000}>素材预算：28,000 字</option>
                  </select>
                </div>

                <div className="flex items-center gap-1 rounded-lg p-0.5 border" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}>
                  <button
                    type="button"
                    onClick={() => setRightTab('prompt')}
                    className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer"
                    style={
                      rightTab === 'prompt'
                        ? { backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }
                        : { color: 'var(--text-muted)' }
                    }
                  >
                    1. 脱敏素材预览
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightTab('report')}
                    className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer flex items-center gap-1"
                    style={
                      rightTab === 'report'
                        ? { backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }
                        : { color: 'var(--text-muted)' }
                    }
                  >
                    <span>2. Gemini 日报回填</span>
                    {incomingReport && (
                      <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
                    )}
                  </button>
                </div>
              </div>

              {rightTab === 'prompt' && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px]">
                  <label className="flex items-center gap-1 cursor-pointer font-medium">
                    <input
                      type="checkbox"
                      checked={redaction.enabled}
                      onChange={(e) => updateRedaction({ enabled: e.target.checked })}
                      className="accent-blue-600"
                    />
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                    <span>本地隐私脱敏</span>
                  </label>

                  {redaction.enabled && (
                    <>
                      <label className="flex items-center gap-1 cursor-pointer" style={{ color: 'var(--text-muted)' }}>
                        <input
                          type="checkbox"
                          checked={redaction.maskSecrets}
                          onChange={(e) => updateRedaction({ maskSecrets: e.target.checked })}
                          className="accent-blue-600"
                        />
                        <span>密钥/密码</span>
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer" style={{ color: 'var(--text-muted)' }}>
                        <input
                          type="checkbox"
                          checked={redaction.maskInternalIps}
                          onChange={(e) => updateRedaction({ maskInternalIps: e.target.checked })}
                          className="accent-blue-600"
                        />
                        <span>内网 IP</span>
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer" style={{ color: 'var(--text-muted)' }}>
                        <input
                          type="checkbox"
                          checked={redaction.maskContacts}
                          onChange={(e) => updateRedaction({ maskContacts: e.target.checked })}
                          className="accent-blue-600"
                        />
                        <span>邮箱/手机</span>
                      </label>
                      <input
                        type="text"
                        value={customKeywordsInput}
                        onChange={(e) => {
                          setCustomKeywordsInput(e.target.value);
                          const words = e.target.value
                            .split(/[,，\s]+/)
                            .map((w) => w.trim())
                            .filter(Boolean);
                          updateRedaction({ customKeywords: words });
                        }}
                        placeholder="自定义屏蔽词（逗号分隔）"
                        className="px-2 py-0.5 rounded border text-[11px] flex-1 min-w-[140px]"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      />
                    </>
                  )}
                </div>
              )}
            </div>

            {rightTab === 'prompt' ? (
              <>
                <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
                  <div className="flex flex-wrap items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                    <span>
                      共 <strong>{promptResult?.projectCount ?? 0}</strong> 个项目 ·{' '}
                      <strong>{promptResult?.conversationCount ?? 0}</strong> 条会话 · 约{' '}
                      <strong className="font-editor-mono">{promptText.length}</strong> 字
                    </span>
                    {promptResult?.truncated && (
                      <span className="text-amber-600">（已按字数预算自动压缩长日志）</span>
                    )}
                    {buildingPrompt && <span>更新预览中...</span>}
                  </div>

                  {promptResult && promptResult.totalRedactions > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 font-medium">
                      已脱敏 {promptResult.totalRedactions} 处：
                      {promptResult.redactionBreakdown
                        .map((b) => `${b.category} ${b.count}`)
                        .join(' · ')}
                    </span>
                  )}
                </div>

                <div className="px-4 pb-2 shrink-0">
                  <input
                    type="text"
                    value={customInstruction}
                    onChange={(e) => setCustomInstruction(e.target.value)}
                    placeholder="可选补充要求（例如：突出今天发版的版本号和性能指标，控制在 400 字内）"
                    className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>

                <div className="flex-1 min-h-0 px-4 pb-3">
                  <textarea
                    value={promptText}
                    onChange={(e) => setPromptText(e.target.value)}
                    className="w-full h-full p-3 rounded-xl border font-editor-mono text-xs leading-relaxed resize-none focus:outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                    placeholder="脱敏后的日报 Prompt 将显示在这里，发送前可任意手工调整..."
                  />
                </div>

                <div
                  className="px-4 py-3 border-t flex flex-wrap items-center justify-between gap-2 shrink-0"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
                >
                  <label className="flex items-center gap-1.5 cursor-pointer text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <input
                      type="checkbox"
                      checked={autoSubmitGemini}
                      onChange={(e) => setAutoSubmitGemini(e.target.checked)}
                      className="accent-blue-600 cursor-pointer"
                    />
                    <span>伴侣扩展填入 Gemini 后自动点击发送</span>
                  </label>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopyPrompt()}
                      disabled={!promptText.trim()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40"
                      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                    >
                      <ClipboardCopy className="w-3.5 h-3.5" />
                      <span>仅复制 Prompt</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleSendToGemini()}
                      disabled={selectedConversations.length === 0 || !promptText.trim()}
                      className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-medium cursor-pointer hover:opacity-90 disabled:opacity-40"
                      style={{
                        backgroundColor: 'var(--accent-primary)',
                        color: 'var(--accent-fg)',
                      }}
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>一键发送给网页端 Gemini</span>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
                  <span style={{ color: 'var(--text-muted)' }}>
                    {incomingReport
                      ? `已收到浏览器扩展从 Gemini 回传的日报（${incomingReport.receivedAt}），核对后一键保存即可。`
                      : '在 Gemini 网页端点击右下角「回传最新日报到 ShowWorker」会自动填充此处，也可以手动粘贴。'}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handlePasteReportFromClipboard()}
                    className="flex items-center gap-1 px-2.5 py-1 rounded border cursor-pointer hover:opacity-85"
                    style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" />
                    <span>从剪贴板粘贴</span>
                  </button>
                </div>

                <div className="flex-1 min-h-0 px-4 pb-3">
                  <textarea
                    value={reportDraft}
                    onChange={(e) => setReportDraft(e.target.value)}
                    className="w-full h-full p-3 rounded-xl border font-editor-mono text-xs leading-relaxed resize-none focus:outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                    placeholder={`# 工作日报（${dateLabel}）\n\n## 项目名称\n- **今日完成**：...\n- **明日计划**：...`}
                  />
                </div>

                <div
                  className="px-4 py-3 border-t flex items-center justify-between gap-2 shrink-0"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
                >
                  <span className="text-[11px] font-editor-mono truncate" style={{ color: 'var(--text-muted)' }}>
                    保存位置：daily/{dateLabel}-日报.md
                  </span>

                  <button
                    type="button"
                    onClick={() => void handleSaveReport()}
                    disabled={savingReport || !reportDraft.trim()}
                    className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-medium cursor-pointer hover:opacity-90 disabled:opacity-40"
                    style={{
                      backgroundColor: 'var(--accent-primary)',
                      color: 'var(--accent-fg)',
                    }}
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{savingReport ? '保存中...' : '保存为今日日报并打开'}</span>
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

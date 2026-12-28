import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  ClipboardPaste,
  ExternalLink,
  EyeOff,
  FolderOpen,
  Gauge,
  GitBranch,
  Loader2,
  NotebookPen,
  Pencil,
  Plug,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { buildPeriodSynthesisPrompt } from '@/core/markdown/imFormatter';
import type {
  AllQuotasSummary,
  ArchiveReportItem,
  BridgeTaskProgress,
  ConversationSource,
  DailyBridgeInfo,
  DailyConversation,
  DailyPromptResult,
  DailyRedactionConfig,
  DailyTemplateId,
  DetectedGeneratorProvider,
  DirectGeneratorProviderId,
  IncomingDailyReport,
  ProviderQuotaInfo,
  ReportOutputKind,
  SourceScanStat,
  TrayReminderConfig,
} from '@/core/models';
import {
  DEFAULT_EXCLUDED_PROJECTS,
  buildDailyPrompt,
  detectGeneratorProviders,
  formatDateRangeLabel,
  formatTokenCount,
  generateDailyReportDirect,
  getDailyBridgeInfo,
  getDailyQuotas,
  getDefaultGitRoots,
  getPresetDateRange,
  getTrayReminderConfig,
  groupConversationsByProject,
  isNonWorkConversation,
  loadPeriodArchives,
  openExtensionFolder,
  openWebTargetFallback,
  queueWebPrompt,
  saveDailyReport,
  saveTrayReminderConfig,
  scanDailyConversations,
  type DatePreset,
} from '@/services/daily/dailyService';
import { copyAsImPlainText } from '@/services/export/exportService';
import { isTauriRuntime } from '@/services/platform';

const REDACTION_PREFS_KEY = 'showworker:daily-redaction:v1';
const PROJECT_OVERRIDES_KEY = 'showworker:daily-project-overrides:v1';
const GENERATOR_PREFS_KEY = 'showworker:daily-generator-prefs:v2';
const EXCLUDED_PROJECTS_KEY = 'showworker:daily-excluded-projects:v1';
const FILTER_NONWORK_KEY = 'showworker:daily-filter-nonwork:v1';
const GIT_ROOTS_KEY = 'showworker:daily-git-roots:v1';

type UnifiedGeneratorMode = 'web_gemini' | 'web_chatgpt' | DirectGeneratorProviderId;

interface GeneratorPrefs {
  mode: UnifiedGeneratorMode;
  autoSaveAfterGenerate: boolean;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  geminiApiKey: string;
  geminiModel: string;
  cliModel: string;
}

const DEFAULT_GENERATOR_PREFS: GeneratorPrefs = {
  mode: 'web_gemini',
  autoSaveAfterGenerate: true,
  openaiBaseUrl: 'http://127.0.0.1:8788/v1',
  openaiApiKey: '',
  openaiModel: 'deepseek-v4.1-flash',
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  cliModel: '',
};

interface DailyReportModalProps {
  open: boolean;
  workspaceRoot?: string;
  incomingReport: IncomingDailyReport | null;
  gptSyncVersion: number;
  memoVersion?: number;
  backfillDate?: string | null;
  onConsumedBackfillDate?: () => void;
  onOpenQuickMemo?: () => void;
  onOpenInsights?: () => void;
  onClose: () => void;
  onClearIncomingReport: () => void;
  onSavedReport: (filePath: string) => Promise<void>;
  onOpenImPublish: (markdown: string, dateLabel: string, isWeekly?: boolean) => void;
  onNotify: (msg: string) => void;
}

const DEFAULT_REDACTION: DailyRedactionConfig = {
  enabled: true,
  maskSecrets: true,
  maskInternalIps: true,
  maskContacts: true,
  customKeywords: [],
};

const PRIMARY_SOURCES: Array<'memo' | 'antigravity' | 'codex' | 'claude' | 'git'> = [
  'memo',
  'antigravity',
  'codex',
  'claude',
  'git',
];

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

function loadGeneratorPrefs(): GeneratorPrefs {
  try {
    const raw = localStorage.getItem(GENERATOR_PREFS_KEY);
    if (!raw) return DEFAULT_GENERATOR_PREFS;
    return { ...DEFAULT_GENERATOR_PREFS, ...(JSON.parse(raw) as Partial<GeneratorPrefs>) };
  } catch {
    return DEFAULT_GENERATOR_PREFS;
  }
}

function loadExcludedProjects(): string[] {
  try {
    const raw = localStorage.getItem(EXCLUDED_PROJECTS_KEY);
    if (!raw) return DEFAULT_EXCLUDED_PROJECTS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((v) => String(v).trim()).filter(Boolean)
      : DEFAULT_EXCLUDED_PROJECTS;
  } catch {
    return DEFAULT_EXCLUDED_PROJECTS;
  }
}

function loadFilterNonWorkTopics(): boolean {
  try {
    const raw = localStorage.getItem(FILTER_NONWORK_KEY);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

function loadSavedGitRoots(): string[] | null {
  try {
    const raw = localStorage.getItem(GIT_ROOTS_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((v) => String(v).trim()).filter(Boolean)
      : null;
  } catch {
    return null;
  }
}

function sourceBadgeStyle(source: ConversationSource): { label: string; bg: string; color: string } {
  if (source === 'memo') {
    return { label: '今日速记', bg: 'rgba(245, 158, 11, 0.16)', color: '#d97706' };
  }
  if (source === 'antigravity') {
    return { label: 'Antigravity', bg: 'rgba(37, 99, 235, 0.14)', color: '#2563eb' };
  }
  if (source === 'codex') {
    return { label: 'Codex', bg: 'rgba(124, 58, 237, 0.14)', color: '#7c3aed' };
  }
  if (source === 'claude') {
    return { label: 'Claude', bg: 'rgba(217, 119, 6, 0.14)', color: '#b45309' };
  }
  if (source === 'git') {
    return { label: 'Git 提交', bg: 'rgba(16, 185, 129, 0.14)', color: '#059669' };
  }
  return { label: 'ChatGPT', bg: 'rgba(16, 163, 127, 0.14)', color: '#0f9d76' };
}

function QuotaProviderCard({ info }: { info: ProviderQuotaInfo }) {
  const badge = sourceBadgeStyle(info.source);
  return (
    <div
      className="rounded-xl border px-3 py-2 flex flex-col justify-between gap-1.5"
      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
      title={info.note || ''}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
            style={{ backgroundColor: badge.bg, color: badge.color }}
          >
            {info.displayName}
          </span>
          {info.planLabel && (
            <span className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
              {info.planLabel}
            </span>
          )}
        </div>
        <span
          className="text-[10px] flex items-center gap-1 shrink-0"
          style={{
            color: info.cliReady || info.windows.length > 0 ? '#10b981' : 'var(--text-muted)',
          }}
          title={info.note || ''}
        >
          <span
            className="w-1.5 h-1.5 rounded-full inline-block"
            style={{
              backgroundColor:
                info.cliReady || info.windows.length > 0 ? '#10b981' : '#94a3b8',
            }}
          />
          {info.cliReady
            ? 'CLI 直连可用'
            : info.windows.length > 0
              ? '已同步配额缓存'
              : '本地日志'}
        </span>
      </div>

      {info.windows.length > 0 ? (
        <div
          className={
            info.windows.length > 2 ? 'grid grid-cols-2 gap-x-2.5 gap-y-1.5' : 'space-y-1.5'
          }
        >
          {info.windows.map((w) => {
            const rem = Math.min(100, Math.max(0, w.remainingPercent));
            const barColor =
              rem <= 15 ? '#ef4444' : rem <= 40 ? '#f59e0b' : '#10b981';
            return (
              <div key={w.label} className="space-y-0.5 min-w-0">
                <div className="flex items-center justify-between gap-1 text-[10px]">
                  <span className="truncate" style={{ color: 'var(--text-muted)' }}>
                    {w.label}
                    {w.resetsAt ? ` · ${w.resetsAt}` : ''}
                  </span>
                  <span className="font-editor-mono font-semibold shrink-0">
                    剩 {Math.round(rem)}%
                  </span>
                </div>
                <div
                  className="w-full h-1.5 rounded-full overflow-hidden"
                  style={{ backgroundColor: 'var(--border-subtle)' }}
                >
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${Math.max(2, rem)}%`, backgroundColor: barColor }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <div>
            <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
              今日 Token
            </div>
            <div className="font-editor-mono font-semibold">
              {formatTokenCount(info.todayTokens)}
              <span className="text-[10px] font-normal ml-1" style={{ color: 'var(--text-muted)' }}>
                ({info.todayCalls}次)
              </span>
            </div>
          </div>
          <div>
            <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
              近 7 天 Token
            </div>
            <div className="font-editor-mono font-semibold">
              {formatTokenCount(info.weekTokens)}
            </div>
          </div>
        </div>
      )}

      {info.windows.length > 0 ? (
        <div
          className="text-[10px] truncate"
          style={{ color: 'var(--text-muted)' }}
          title={
            info.topModels.length > 0
              ? `常用模型：${info.topModels.map((m) => `${m.model}: ${formatTokenCount(m.totalTokens)}`).join(' / ')}`
              : info.note || ''
          }
        >
          今日 {formatTokenCount(info.todayTokens)} · 7日 {formatTokenCount(info.weekTokens)}
          {info.topModels.length > 0 ? ` · ${info.topModels[0].model}` : ''}
        </div>
      ) : info.topModels.length > 0 ? (
        <div
          className="text-[10px] truncate"
          style={{ color: 'var(--text-muted)' }}
          title={info.topModels.map((m) => `${m.model}: ${formatTokenCount(m.totalTokens)}`).join(' / ')}
        >
          常用：{info.topModels[0].model}
        </div>
      ) : (
        <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
          今日 {formatTokenCount(info.todayTokens)} · 7日 {formatTokenCount(info.weekTokens)}
        </div>
      )}
    </div>
  );
}

export function DailyReportModal({
  open,
  workspaceRoot,
  incomingReport,
  gptSyncVersion,
  memoVersion = 0,
  backfillDate,
  onConsumedBackfillDate,
  onOpenQuickMemo,
  onOpenInsights,
  onClose,
  onClearIncomingReport,
  onSavedReport,
  onOpenImPublish,
  onNotify,
}: DailyReportModalProps) {
  const initialToday = useMemo(() => getPresetDateRange('today'), []);
  const [startDate, setStartDate] = useState(initialToday.startDate);
  const [endDate, setEndDate] = useState(initialToday.endDate);
  const [activePreset, setActivePreset] = useState<DatePreset | 'custom'>('today');
  const [enabledSources, setEnabledSources] = useState<
    Record<'memo' | 'antigravity' | 'codex' | 'claude' | 'git', boolean>
  >({
    memo: true,
    antigravity: true,
    codex: true,
    claude: true,
    git: true,
  });
  const [gitRoots, setGitRoots] = useState<string[]>(() => loadSavedGitRoots() ?? []);
  const [hasCustomGitRoots, setHasCustomGitRoots] = useState<boolean>(
    () => loadSavedGitRoots() !== null,
  );
  const [gitRootsLoaded, setGitRootsLoaded] = useState<boolean>(() => loadSavedGitRoots() !== null);
  const [showGitRootsPanel, setShowGitRootsPanel] = useState(false);
  const [newGitRootInput, setNewGitRootInput] = useState('');
  const scanSeqRef = useRef(0);

  const [reportMode, setReportMode] = useState<'daily_from_sources' | 'weekly_from_saved'>(
    'daily_from_sources',
  );
  const [periodSynthKind, setPeriodSynthKind] = useState<'weekly' | 'monthly' | 'review'>(
    'weekly',
  );
  const [preferWeeklyRollup, setPreferWeeklyRollup] = useState(false);
  const [savedReports, setSavedReports] = useState<ArchiveReportItem[]>([]);
  const [selectedSavedPaths, setSelectedSavedPaths] = useState<Set<string>>(new Set());
  const [loadingSavedReports, setLoadingSavedReports] = useState(false);

  const [showReminderPanel, setShowReminderPanel] = useState(false);
  const [trayConfig, setTrayConfig] = useState<TrayReminderConfig>({
    closeToTray: true,
    reminderEnabled: false,
    reminderTime: '17:50',
    workspaceRoot: workspaceRoot ?? '',
  });

  const [scanning, setScanning] = useState(false);
  const [conversations, setConversations] = useState<DailyConversation[]>([]);
  const [scanStats, setScanStats] = useState<SourceScanStat[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [projectOverrides, setProjectOverrides] = useState<Record<string, string>>(loadProjectOverrides);
  const [excludedProjects, setExcludedProjects] = useState<string[]>(loadExcludedProjects);
  const [filterNonWorkTopics, setFilterNonWorkTopics] = useState<boolean>(loadFilterNonWorkTopics);
  const [showExcludedDrawer, setShowExcludedDrawer] = useState(false);
  const [newExcludedInput, setNewExcludedInput] = useState('');
  const [editingProjectConvId, setEditingProjectConvId] = useState<string | null>(null);
  const [editingProjectValue, setEditingProjectValue] = useState('');

  const filterStateRef = useRef({
    projectOverrides,
    excludedProjects,
    filterNonWorkTopics,
  });
  filterStateRef.current = {
    projectOverrides,
    excludedProjects,
    filterNonWorkTopics,
  };

  const [templateId, setTemplateId] = useState<DailyTemplateId>('project_compact');
  const [maxChars, setMaxChars] = useState<number>(16000);
  const [customInstruction, setCustomInstruction] = useState('');
  const [redaction, setRedaction] = useState<DailyRedactionConfig>(loadSavedRedaction);
  const [customKeywordsInput, setCustomKeywordsInput] = useState(
    () => loadSavedRedaction().customKeywords.join(', '),
  );
  const [autoSubmitWeb, setAutoSubmitWeb] = useState(true);

  const [promptResult, setPromptResult] = useState<DailyPromptResult | null>(null);
  const [promptText, setPromptText] = useState('');
  const [buildingPrompt, setBuildingPrompt] = useState(false);

  const [rightTab, setRightTab] = useState<'prompt' | 'report'>('prompt');
  const [reportDraft, setReportDraft] = useState('');
  const [savingReport, setSavingReport] = useState(false);
  const [generatingDirect, setGeneratingDirect] = useState(false);
  const [waitingWebTarget, setWaitingWebTarget] = useState<'gemini' | 'chatgpt' | null>(null);
  const [lastGenerateMeta, setLastGenerateMeta] = useState<string | null>(null);
  const [lastHandledReportId, setLastHandledReportId] = useState<string | null>(null);

  const [providers, setProviders] = useState<DetectedGeneratorProvider[]>([]);
  const [genPrefs, setGenPrefs] = useState<GeneratorPrefs>(loadGeneratorPrefs);

  const [quotas, setQuotas] = useState<AllQuotasSummary | null>(null);
  const [loadingQuotas, setLoadingQuotas] = useState(false);
  const [showQuotasBar, setShowQuotasBar] = useState(true);

  const [bridgeInfo, setBridgeInfo] = useState<DailyBridgeInfo | null>(null);
  const [showBridgePanel, setShowBridgePanel] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [liveBridgeProgress, setLiveBridgeProgress] = useState<BridgeTaskProgress | null>(null);
  const [waitingStartedAt, setWaitingStartedAt] = useState<number | null>(null);
  const [waitingElapsedSec, setWaitingElapsedSec] = useState(0);
  const [copiedDiag, setCopiedDiag] = useState(false);

  const dateLabel = useMemo(
    () => formatDateRangeLabel(startDate, endDate),
    [startDate, endDate],
  );

  const activeSourceList = useMemo<ConversationSource[]>(() => {
    const out: ConversationSource[] = [];
    if (enabledSources.memo) out.push('memo');
    if (enabledSources.antigravity) out.push('antigravity');
    if (enabledSources.codex) out.push('codex');
    if (enabledSources.claude) out.push('claude');
    if (enabledSources.git) out.push('git');
    return out;
  }, [enabledSources]);

  const selectedSavedReportItems = useMemo(
    () => savedReports.filter((r) => selectedSavedPaths.has(r.filePath)),
    [savedReports, selectedSavedPaths],
  );

  const effectiveOutputKind: ReportOutputKind =
    reportMode === 'weekly_from_saved'
      ? periodSynthKind
      : templateId === 'weekly_review'
        ? 'weekly'
        : 'daily';
  const isWeeklyOutput = effectiveOutputKind !== 'daily';
  const reportKindLabel =
    effectiveOutputKind === 'monthly'
      ? '月报'
      : effectiveOutputKind === 'review'
        ? '述职总结'
        : effectiveOutputKind === 'weekly'
          ? '周报'
          : '日报';
  const reportFolderLabel =
    effectiveOutputKind === 'monthly'
      ? 'monthly'
      : effectiveOutputKind === 'review'
        ? 'reviews'
        : effectiveOutputKind === 'weekly'
          ? 'weekly'
          : 'daily';

  const groupedProjects = useMemo(
    () => groupConversationsByProject(conversations, projectOverrides),
    [conversations, projectOverrides],
  );

  const { workProjectGroups, excludedConversations } = useMemo(() => {
    const workGroups: typeof groupedProjects = [];
    const excluded: DailyConversation[] = [];

    for (const group of groupedProjects) {
      const workConvs: DailyConversation[] = [];
      for (const conv of group.conversations) {
        if (
          isNonWorkConversation(
            conv,
            group.projectName,
            excludedProjects,
            filterNonWorkTopics,
          )
        ) {
          excluded.push(conv);
        } else {
          workConvs.push(conv);
        }
      }
      if (workConvs.length > 0) {
        workGroups.push({
          projectName: group.projectName,
          conversations: workConvs,
          totalTurns: workConvs.reduce((acc, c) => acc + c.turnCount, 0),
          totalChars: workConvs.reduce((acc, c) => acc + c.charCount, 0),
        });
      }
    }

    return { workProjectGroups: workGroups, excludedConversations: excluded };
  }, [groupedProjects, excludedProjects, filterNonWorkTopics]);

  const workConversationIds = useMemo(() => {
    const ids: string[] = [];
    for (const g of workProjectGroups) {
      for (const c of g.conversations) {
        ids.push(c.id);
      }
    }
    return ids;
  }, [workProjectGroups]);

  const saveExcludedProjects = (next: string[]) => {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of next) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(cleaned);
      }
    }
    setExcludedProjects(deduped);
    localStorage.setItem(EXCLUDED_PROJECTS_KEY, JSON.stringify(deduped));
  };

  const excludeProjectPermanently = (projectName: string, convsInGroup: DailyConversation[]) => {
    saveExcludedProjects([...excludedProjects, projectName]);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const c of convsInGroup) {
        next.delete(c.id);
      }
      return next;
    });
    onNotify(`已将「${projectName}」设为非工作项目，今后将自动忽略（可在底部展开恢复）`);
  };

  const restoreExcludedProject = (projectName: string) => {
    const targetLower = projectName.trim().toLowerCase();
    const nextList = excludedProjects.filter((p) => p.trim().toLowerCase() !== targetLower);
    saveExcludedProjects(nextList);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const conv of conversations) {
        const eff = (projectOverrides[conv.id] ?? conv.projectName).trim() || '通用 / 未归类';
        if (
          eff.toLowerCase() === targetLower &&
          !isNonWorkConversation(conv, eff, nextList, filterNonWorkTopics)
        ) {
          next.add(conv.id);
        }
      }
      return next;
    });
    onNotify(`已恢复项目「${projectName}」参与日报汇总`);
  };

  const handleAddExcludedProject = () => {
    const name = newExcludedInput.trim();
    if (!name) return;
    saveExcludedProjects([...excludedProjects, name]);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const conv of conversations) {
        const eff = (projectOverrides[conv.id] ?? conv.projectName).trim() || '通用 / 未归类';
        if (eff.toLowerCase() === name.toLowerCase()) {
          next.delete(conv.id);
        }
      }
      return next;
    });
    setNewExcludedInput('');
  };

  const toggleFilterNonWork = (enabled: boolean) => {
    setFilterNonWorkTopics(enabled);
    localStorage.setItem(FILTER_NONWORK_KEY, String(enabled));
    if (enabled) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const conv of conversations) {
          const eff = (projectOverrides[conv.id] ?? conv.projectName).trim() || '通用 / 未归类';
          if (isNonWorkConversation(conv, eff, excludedProjects, true)) {
            next.delete(conv.id);
          }
        }
        return next;
      });
    }
  };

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

  const hasSelectedMaterial =
    reportMode === 'weekly_from_saved'
      ? selectedSavedReportItems.length > 0
      : selectedConversations.length > 0;

  const updateGenPrefs = (patch: Partial<GeneratorPrefs>) => {
    setGenPrefs((prev) => {
      const next = { ...prev, ...patch };
      localStorage.setItem(GENERATOR_PREFS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const refreshBridgeAndProviders = useCallback(async () => {
    try {
      const [info, detected] = await Promise.all([
        getDailyBridgeInfo(),
        detectGeneratorProviders(),
      ]);
      setBridgeInfo(info);
      if (info?.lastProgress) {
        setLiveBridgeProgress((prev) => prev ?? info.lastProgress ?? null);
      }
      setProviders(detected);
    } catch {
      // ignore in web preview
    }
  }, []);

  const refreshQuotas = useCallback(async () => {
    setLoadingQuotas(true);
    try {
      const res = await getDailyQuotas();
      setQuotas(res);
    } catch {
      // ignore
    } finally {
      setLoadingQuotas(false);
    }
  }, []);

  const customGitRootsParam = useMemo(
    () => (hasCustomGitRoots ? gitRoots : undefined),
    [hasCustomGitRoots, gitRoots],
  );

  const pickDefaultArchivePaths = useCallback(
    (items: ArchiveReportItem[], useWeeklyRollup: boolean): Set<string> => {
      if (useWeeklyRollup && items.some((i) => i.kind === 'weekly')) {
        return new Set(
          items.filter((i) => !i.coveredByWeekly).map((i) => i.filePath),
        );
      }
      const dailyOnly = items.filter((i) => i.kind === 'daily');
      if (dailyOnly.length > 0) {
        return new Set(dailyOnly.map((i) => i.filePath));
      }
      return new Set(items.map((i) => i.filePath));
    },
    [],
  );

  const runScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    if (activeSourceList.length === 0) {
      setConversations([]);
      setScanStats([]);
      setSelectedIds(new Set());
      setScanning(false);
      return;
    }
    setScanning(true);
    try {
      const res = await scanDailyConversations(
        startDate,
        endDate,
        activeSourceList,
        customGitRootsParam,
        workspaceRoot,
      );
      if (seq !== scanSeqRef.current) return;
      setConversations(res.conversations);
      setScanStats(res.stats);
      const {
        projectOverrides: curOverrides,
        excludedProjects: curExcluded,
        filterNonWorkTopics: curFilterPersonal,
      } = filterStateRef.current;
      const defaultSelected = res.conversations
        .filter((c) => {
          const eff = (curOverrides[c.id] ?? c.projectName).trim() || '通用 / 未归类';
          return !isNonWorkConversation(c, eff, curExcluded, curFilterPersonal);
        })
        .map((c) => c.id);
      setSelectedIds(new Set(defaultSelected));
    } catch (err) {
      if (seq === scanSeqRef.current) {
        onNotify(`扫描对话失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (seq === scanSeqRef.current) {
        setScanning(false);
      }
    }
  }, [activeSourceList, customGitRootsParam, endDate, onNotify, startDate, workspaceRoot]);

  const runLoadSavedReports = useCallback(async () => {
    if (!workspaceRoot) {
      setSavedReports([]);
      setSelectedSavedPaths(new Set());
      return;
    }
    setLoadingSavedReports(true);
    try {
      const items = await loadPeriodArchives(workspaceRoot, startDate, endDate);
      setSavedReports(items);
      setSelectedSavedPaths(pickDefaultArchivePaths(items, preferWeeklyRollup));
    } catch (err) {
      onNotify(`读取历史归档失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingSavedReports(false);
    }
  }, [endDate, onNotify, pickDefaultArchivePaths, preferWeeklyRollup, startDate, workspaceRoot]);

  useEffect(() => {
    if (!open || !backfillDate) return;
    setReportMode('daily_from_sources');
    setActivePreset('custom');
    setStartDate(backfillDate);
    setEndDate(backfillDate);
    onConsumedBackfillDate?.();
  }, [open, backfillDate, onConsumedBackfillDate]);

  useEffect(() => {
    if (!open) return;
    void getTrayReminderConfig()
      .then((cfg) => {
        const mergedRoot = cfg.workspaceRoot || workspaceRoot || '';
        setTrayConfig({ ...cfg, workspaceRoot: mergedRoot });
        if (workspaceRoot && cfg.workspaceRoot !== workspaceRoot && cfg.reminderEnabled) {
          void saveTrayReminderConfig({ ...cfg, workspaceRoot });
        }
      })
      .catch(() => {
        // ignore in web preview
      });
  }, [open, workspaceRoot]);

  useEffect(() => {
    if (!open || gitRootsLoaded) return;
    setGitRootsLoaded(true);
    void getDefaultGitRoots()
      .then((defaults) => {
        if (defaults.length > 0) {
          setGitRoots((prev) => (prev.length > 0 ? prev : defaults));
        }
      })
      .catch(() => {
        // ignore in web preview
      });
  }, [open, gitRootsLoaded]);

  useEffect(() => {
    if (!open) return;
    void refreshBridgeAndProviders();
    void refreshQuotas();
  }, [open, refreshBridgeAndProviders, refreshQuotas]);

  useEffect(() => {
    if (!open) return;
    if (reportMode === 'weekly_from_saved') {
      void runLoadSavedReports();
    } else {
      void runScan();
    }
  }, [open, reportMode, runScan, runLoadSavedReports, gptSyncVersion, memoVersion]);

  useEffect(() => {
    if (!incomingReport || incomingReport.id === lastHandledReportId) return;
    setLastHandledReportId(incomingReport.id);
    setWaitingWebTarget(null);
    setWaitingStartedAt(null);
    setWaitingElapsedSec(0);
    setLiveBridgeProgress(null);
    setReportDraft(incomingReport.markdown);
    setLastGenerateMeta(`网页端自动回传（${incomingReport.receivedAt}）`);
    setRightTab('report');

    if ((incomingReport.autoSave || genPrefs.autoSaveAfterGenerate) && workspaceRoot) {
      const targetLabel = incomingReport.dateLabel || dateLabel;
      setSavingReport(true);
      void saveDailyReport(workspaceRoot, targetLabel, incomingReport.markdown, effectiveOutputKind)
        .then(async (savedPath) => {
          onClearIncomingReport();
          await onSavedReport(savedPath);
          onNotify(`已自动接收并打开：${reportFolderLabel}/${targetLabel}-${reportKindLabel}.md`);
          onClose();
        })
        .catch((err) => {
          onNotify(`自动保存失败：${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => setSavingReport(false));
    }
  }, [
    incomingReport,
    lastHandledReportId,
    genPrefs.autoSaveAfterGenerate,
    workspaceRoot,
    dateLabel,
    effectiveOutputKind,
    reportFolderLabel,
    reportKindLabel,
    onClearIncomingReport,
    onSavedReport,
    onNotify,
    onClose,
  ]);

  useEffect(() => {
    if (!open) return;
    if (reportMode === 'weekly_from_saved') {
      if (selectedSavedReportItems.length === 0) {
        setPromptResult(null);
        setPromptText('');
        setBuildingPrompt(false);
        return;
      }
      const periodPrompt = buildPeriodSynthesisPrompt({
        kind: periodSynthKind,
        dateRangeLabel: dateLabel,
        reports: selectedSavedReportItems,
        customInstruction,
      });
      setPromptResult({
        prompt: periodPrompt,
        charCount: periodPrompt.length,
        projectCount: selectedSavedReportItems.length,
        conversationCount: selectedSavedReportItems.length,
        totalRedactions: 0,
        redactionBreakdown: [],
        truncated: false,
      });
      setPromptText(periodPrompt);
      setBuildingPrompt(false);
      return;
    }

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
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    open,
    reportMode,
    periodSynthKind,
    selectedSavedReportItems,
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

  const saveGitRoots = (next: string[]) => {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of next) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(cleaned);
      }
    }
    setGitRoots(deduped);
    setHasCustomGitRoots(true);
    localStorage.setItem(GIT_ROOTS_KEY, JSON.stringify(deduped));
  };

  const handleAddGitRoot = () => {
    const trimmed = newGitRootInput.trim();
    if (!trimmed) return;
    saveGitRoots([...gitRoots, trimmed]);
    setNewGitRootInput('');
  };

  const handleRemoveGitRoot = (target: string) => {
    saveGitRoots(gitRoots.filter((r) => r.toLowerCase() !== target.toLowerCase()));
  };

  const handleResetGitRoots = async () => {
    try {
      const defaults = await getDefaultGitRoots();
      setGitRoots(defaults);
      setHasCustomGitRoots(false);
      localStorage.removeItem(GIT_ROOTS_KEY);
      onNotify(
        defaults.length > 0
          ? `已恢复默认 Git 扫描目录：${defaults.join('、')}`
          : '未自动探测到常用代码根目录，请手动添加目录路径',
      );
    } catch {
      // ignore
    }
  };

  const handleUpdateTrayConfig = async (patch: Partial<TrayReminderConfig>) => {
    const next: TrayReminderConfig = {
      ...trayConfig,
      ...patch,
      workspaceRoot: workspaceRoot ?? trayConfig.workspaceRoot,
    };
    setTrayConfig(next);
    try {
      const saved = await saveTrayReminderConfig(next);
      setTrayConfig(saved);
    } catch (err) {
      onNotify(`保存提醒与托盘配置失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSwitchPeriodSynthKind = (kind: 'weekly' | 'monthly' | 'review') => {
    setPeriodSynthKind(kind);
    const nextRollup = kind !== 'weekly';
    setPreferWeeklyRollup(nextRollup);
    if (kind === 'weekly') {
      applyPreset('thisWeek');
    } else if (kind === 'monthly') {
      applyPreset('thisMonth');
    } else {
      applyPreset('thisQuarter');
    }
  };

  const handleTogglePreferWeeklyRollup = (checked: boolean) => {
    setPreferWeeklyRollup(checked);
    setSelectedSavedPaths(pickDefaultArchivePaths(savedReports, checked));
  };

  const handleToggleWeeklyMode = () => {
    if (reportMode === 'weekly_from_saved') {
      setReportMode('daily_from_sources');
      return;
    }
    if (!workspaceRoot) {
      onNotify('请先在主界面打开保存日报的工作区文件夹，再汇总已有归档合成周报/月报/述职');
      return;
    }
    if (startDate === endDate) {
      const targetPreset: DatePreset =
        periodSynthKind === 'monthly'
          ? 'thisMonth'
          : periodSynthKind === 'review'
            ? 'thisQuarter'
            : 'thisWeek';
      const range = getPresetDateRange(targetPreset);
      setActivePreset(targetPreset);
      setStartDate(range.startDate);
      setEndDate(range.endDate);
    }
    setReportMode('weekly_from_saved');
  };

  const toggleSavedReport = (filePath: string) => {
    setSelectedSavedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const handleCopyImPlainDraft = async () => {
    if (!reportDraft.trim()) return;
    try {
      const { charCount } = await copyAsImPlainText(reportDraft);
      onNotify(`已复制 IM 汇报纯文本（${charCount} 字），可直接粘贴到微信 / 企微 / 飞书`);
    } catch (err) {
      onNotify(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOneClickGenerate = async () => {
    if (!promptText.trim() || !hasSelectedMaterial) {
      onNotify(
        reportMode === 'weekly_from_saved'
          ? '请先在左侧勾选至少一篇历史日报'
          : '请先在左侧勾选至少一条工作对话或 Git 提交记录',
      );
      return;
    }

    if (genPrefs.mode === 'web_gemini' || genPrefs.mode === 'web_chatgpt') {
      const target = genPrefs.mode === 'web_chatgpt' ? 'chatgpt' : 'gemini';
      await handleSendToWeb(target, true);
      return;
    }

    const provider = genPrefs.mode;
    setGeneratingDirect(true);
    try {
      const model =
        provider === 'openai_api'
          ? genPrefs.openaiModel
          : provider === 'gemini_api'
            ? genPrefs.geminiModel
            : genPrefs.cliModel;
      const apiKey =
        provider === 'openai_api'
          ? genPrefs.openaiApiKey
          : provider === 'gemini_api'
            ? genPrefs.geminiApiKey
            : undefined;
      const apiBaseUrl =
        provider === 'openai_api' ? genPrefs.openaiBaseUrl : undefined;

      const res = await generateDailyReportDirect({
        provider,
        prompt: promptText,
        model,
        apiBaseUrl,
        apiKey,
      });

      const providerLabel =
        providers.find((p) => p.id === res.provider)?.label ?? res.provider;
      const sec = (res.elapsedMs / 1000).toFixed(1);
      setReportDraft(res.markdown);
      setLastGenerateMeta(`${providerLabel} 直接生成（耗时 ${sec}s）`);
      setRightTab('report');

      if (genPrefs.autoSaveAfterGenerate && workspaceRoot) {
        const savedPath = await saveDailyReport(
          workspaceRoot,
          dateLabel,
          res.markdown,
          effectiveOutputKind,
        );
        onClearIncomingReport();
        await onSavedReport(savedPath);
        onNotify(
          `已由 ${providerLabel} 生成并打开：${reportFolderLabel}/${dateLabel}-${reportKindLabel}.md（${sec}s）`,
        );
        onClose();
      } else {
        onNotify(
          `已由 ${providerLabel} 自动生成并回填${reportKindLabel}（耗时 ${sec}s），核对后点保存即可`,
        );
      }
      void refreshQuotas();
    } catch (err) {
      onNotify(`一键生成失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGeneratingDirect(false);
    }
  };

  const handleSendToWeb = async (target: 'gemini' | 'chatgpt', autoReturn = true) => {
    if (!promptText.trim() || !hasSelectedMaterial) {
      onNotify(
        reportMode === 'weekly_from_saved'
          ? '请先在左侧勾选至少一篇历史日报'
          : '请先在左侧勾选至少一条工作对话或 Git 提交记录',
      );
      return;
    }
    const label = target === 'chatgpt' ? 'ChatGPT' : 'Gemini';
    try {
      try {
        await navigator.clipboard.writeText(promptText);
      } catch {
        // 忽略剪贴板权限异常
      }
      const queued = await queueWebPrompt({
        target,
        dateLabel,
        prompt: promptText,
        autoSubmit: autoSubmitWeb || autoReturn,
        autoReturn,
        openBrowser: true,
      });
      if (autoReturn) {
        setWaitingWebTarget(target);
        setWaitingStartedAt(Date.now());
        setWaitingElapsedSec(0);
        setLiveBridgeProgress({
          target,
          promptId: queued?.promptId ?? null,
          stage: 'queued',
          message: `已派发至网页端 ${label}，等待扩展接管...`,
          updatedAt: new Date().toLocaleTimeString(),
        });
      }
      await refreshBridgeAndProviders();

      if (queued?.reusedExistingTab) {
        onNotify(
          autoReturn
            ? `⚡ 已静默复用已打开的网页端 ${label} 标签页（未新开窗口），正在自动生成并等待回传...`
            : `⚡ 已静默投递到已打开的网页端 ${label} 标签页（未新开窗口）`,
        );
        // 7.5s 安全兜底：仅当浏览器完全未启动或扩展未响应接管时，才自动打开一次兜底
        setTimeout(() => {
          void getDailyBridgeInfo().then((info) => {
            if (info?.hasPendingPrompt) {
              void openWebTargetFallback(target);
              onNotify(`未检测到浏览器伴侣扩展接管，已自动打开网页端 ${label} 兜底`);
            }
          });
        }, 7500);
      } else {
        onNotify(
          autoReturn
            ? `已打开网页端 ${label}（后续点击将自动复用该标签页）：伴侣插件将自动填框、发送并回传保存！`
            : `已打开网页端 ${label} 并复制 Prompt（后续点击将自动复用该标签页）`,
        );
      }
    } catch (err) {
      setWaitingWebTarget(null);
      setWaitingStartedAt(null);
      setWaitingElapsedSec(0);
      onNotify(`发送到网页端 ${label} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  useEffect(() => {
    if (!open || !isTauriRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<BridgeTaskProgress>('showworker://bridge-progress', (event) => {
      const payload = event.payload;
      if (!payload) return;
      setLiveBridgeProgress(payload);
      if (payload.diagnosticSummary) {
        setBridgeInfo((prev) =>
          prev
            ? {
                ...prev,
                lastDiagnosticSummary: payload.diagnosticSummary,
                lastDiagnosticAt: payload.updatedAt,
              }
            : prev,
        );
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || (!showBridgePanel && !waitingWebTarget)) return;
    const timer = setInterval(() => {
      void getDailyBridgeInfo()
        .then((info) => {
          if (info) setBridgeInfo(info);
        })
        .catch(() => undefined);
    }, 5000);
    return () => clearInterval(timer);
  }, [open, showBridgePanel, waitingWebTarget]);

  useEffect(() => {
    if (!waitingWebTarget || !waitingStartedAt) {
      setWaitingElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setWaitingElapsedSec(Math.floor((Date.now() - waitingStartedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [waitingWebTarget, waitingStartedAt]);

  const latestDiagnosticSummary =
    liveBridgeProgress?.diagnosticSummary || bridgeInfo?.lastDiagnosticSummary || '';

  const handleCopyDiagnostic = async () => {
    if (!latestDiagnosticSummary) return;
    try {
      await navigator.clipboard.writeText(latestDiagnosticSummary);
      setCopiedDiag(true);
      setTimeout(() => setCopiedDiag(false), 1800);
      onNotify('已复制脱敏 DOM 诊断摘要（不含任何正文或提示词）');
    } catch {
      onNotify('复制诊断摘要失败，请检查剪贴板权限');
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
      onNotify(`请先生成或粘贴${reportKindLabel} Markdown 内容`);
      return;
    }
    setSavingReport(true);
    try {
      const savedPath = await saveDailyReport(
        workspaceRoot,
        dateLabel,
        reportDraft,
        effectiveOutputKind,
      );
      onClearIncomingReport();
      await onSavedReport(savedPath);
      onNotify(`${reportKindLabel}已保存并打开：${reportFolderLabel}/${dateLabel}-${reportKindLabel}.md`);
      onClose();
    } catch (err) {
      onNotify(`保存${reportKindLabel}失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingReport(false);
    }
  };

  const handleCopyToken = async () => {
    if (!bridgeInfo?.token) return;
    try {
      await navigator.clipboard.writeText(bridgeInfo.token);
      setCopiedToken(true);
      onNotify('已复制桥接配对 Token');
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

  const selectedProviderMeta =
    genPrefs.mode === 'web_gemini' || genPrefs.mode === 'web_chatgpt'
      ? undefined
      : providers.find((p) => p.id === genPrefs.mode);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl h-[90vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden text-xs"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div
          className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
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
              <div className="font-semibold text-sm leading-tight">AI 日报与周期述职工作台</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                今日速记 + AI 对话 + Git 提交联动 · 周报/月报/晋升述职一键合成 · 办公 IM 一键投递
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenQuickMemo && (
              <button
                type="button"
                onClick={onOpenQuickMemo}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
                title="随手记一条今日会议/线下排查速记（Ctrl+Shift+M）"
              >
                <NotebookPen className="w-3.5 h-3.5 text-amber-500" />
                <span>随手速记</span>
              </button>
            )}

            {onOpenInsights && (
              <button
                type="button"
                onClick={onOpenInsights}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
                title="查看 12 周打卡热力图、漏写补写与项目精力分布"
              >
                <BarChart3 className="w-3.5 h-3.5 text-emerald-600" />
                <span>复盘看板</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowReminderPanel((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
              style={{
                borderColor:
                  trayConfig.reminderEnabled || showReminderPanel
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor: showReminderPanel ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              }}
              title="配置系统托盘常驻与工作日下班前日报定时提醒"
            >
              <Bell
                className="w-3.5 h-3.5"
                style={{
                  color: trayConfig.reminderEnabled ? '#f59e0b' : 'var(--text-muted)',
                }}
              />
              <span>
                {trayConfig.reminderEnabled ? `提醒 ${trayConfig.reminderTime}` : '定时提醒'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowQuotasBar((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: showQuotasBar ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              }}
              title="展开/收起 Antigravity、Codex、Claude 额度与用量面板"
            >
              <Gauge className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
              <span>额度概览</span>
            </button>

            <button
              type="button"
              onClick={() => setShowBridgePanel((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85"
              style={{
                borderColor: bridgeInfo?.extensionOutdated
                  ? 'rgba(245, 158, 11, 0.7)'
                  : 'var(--border-subtle)',
                backgroundColor: showBridgePanel
                  ? 'var(--accent-soft)'
                  : bridgeInfo?.extensionOutdated
                    ? 'rgba(245, 158, 11, 0.14)'
                    : 'var(--bg-canvas)',
              }}
              title="配置与诊断网页端 Gemini / ChatGPT 伴侣扩展"
            >
              {bridgeInfo?.extensionOutdated ? (
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
              ) : (
                <Plug
                  className="w-3.5 h-3.5"
                  style={{
                    color: bridgeInfo?.extensionOnline
                      ? '#10b981'
                      : bridgeInfo?.running
                        ? '#3b82f6'
                        : 'var(--text-muted)',
                  }}
                />
              )}
              <span>
                {bridgeInfo?.extensionOutdated
                  ? '扩展需更新'
                  : bridgeInfo?.extensionOnline && bridgeInfo.connectedExtensionVersion
                    ? `桥接 v${bridgeInfo.connectedExtensionVersion}`
                    : '网页桥接'}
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

        {/* 三端额度 / 用量概览条 */}
        {showQuotasBar && (
          <div
            className="px-4 py-2.5 border-b shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
          >
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium">
                <Activity className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
                <span>模型额度与近期用量（Antigravity / Codex / Claude）</span>
                {quotas?.collectedAt && (
                  <span className="font-normal text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    更新于 {quotas.collectedAt.slice(11, 19)}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void refreshQuotas()}
                disabled={loadingQuotas}
                className="flex items-center gap-1 text-[11px] cursor-pointer hover:opacity-80 disabled:opacity-50"
                style={{ color: 'var(--text-muted)' }}
              >
                <RefreshCw className={`w-3 h-3 ${loadingQuotas ? 'animate-spin' : ''}`} />
                <span>刷新额度</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              {(quotas?.providers ?? []).map((p) => (
                <QuotaProviderCard key={p.source} info={p} />
              ))}
              {!quotas && (
                <div className="col-span-3 text-[11px] py-1" style={{ color: 'var(--text-muted)' }}>
                  {loadingQuotas ? '正在读取本地额度与 Token 用量统计...' : '桌面端运行时自动读取本地额度信息。'}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 伴侣扩展配对折叠面板 */}
        {showBridgePanel && (
          <div
            className="px-4 py-2.5 border-b text-xs space-y-1.5 shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                网页端伴侣扩展（可选：仅在使用「发到网页端 Gemini / GPT」时需要；本地直连生成无需安装插件）
              </div>
              <button
                type="button"
                onClick={() => void handleOpenExtensionFolder()}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>打开扩展文件夹</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <span>
                端口：<code className="font-editor-mono">127.0.0.1:{bridgeInfo?.port ?? 27182}</code>
              </span>
              <span className="flex items-center gap-1">
                扩展状态：
                <strong
                  className={
                    bridgeInfo?.extensionOnline ? 'text-emerald-600' : 'text-slate-500'
                  }
                >
                  {bridgeInfo?.extensionOnline ? '在线' : '未连接'}
                </strong>
                {bridgeInfo?.connectedExtensionVersion && (
                  <code className="font-editor-mono">v{bridgeInfo.connectedExtensionVersion}</code>
                )}
                {bridgeInfo?.bundledExtensionVersion && (
                  <span style={{ color: 'var(--text-muted)' }}>
                    （应用内置 v{bridgeInfo.bundledExtensionVersion}）
                  </span>
                )}
              </span>
              <span style={{ color: 'var(--text-muted)' }}>
                标签数：Gemini {bridgeInfo?.geminiTabCount ?? 0} / ChatGPT{' '}
                {bridgeInfo?.chatgptTabCount ?? 0}
              </span>
              <span className="flex items-center gap-1.5">
                Token：
                <code className="font-editor-mono">
                  {bridgeInfo?.token ? `${bridgeInfo.token.slice(0, 8)}••••••${bridgeInfo.token.slice(-6)}` : '仅桌面端'}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyToken()}
                  disabled={!bridgeInfo?.token}
                  className="flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer disabled:opacity-40"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  {copiedToken ? <Check className="w-3 h-3 text-emerald-500" /> : <ClipboardCopy className="w-3 h-3" />}
                  <span>{copiedToken ? '已复制' : '复制'}</span>
                </button>
              </span>
            </div>
            {bridgeInfo?.extensionOutdated && (
              <div className="px-2.5 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-[11px] flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span>
                    检测到已加载扩展版本（v{bridgeInfo.connectedExtensionVersion}）落后于应用内置版本（v
                    {bridgeInfo.bundledExtensionVersion}），请点击右侧「打开扩展文件夹」并在浏览器扩展页点击刷新，然后刷新 Gemini / ChatGPT 标签页。
                  </span>
                </span>
              </div>
            )}
            {latestDiagnosticSummary && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}>
                  最近诊断（{liveBridgeProgress?.updatedAt || bridgeInfo?.lastDiagnosticAt || '已采集'}）：仅含脱敏 DOM 层级与命中统计，不含任何正文或提示词
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyDiagnostic()}
                  className="flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer hover:opacity-85"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  {copiedDiag ? (
                    <Check className="w-3 h-3 text-emerald-500" />
                  ) : (
                    <ClipboardCopy className="w-3 h-3" />
                  )}
                  <span>{copiedDiag ? '已复制诊断' : '复制脱敏 DOM 诊断摘要'}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* 系统托盘常驻与工作日定时提醒面板 */}
        {showReminderPanel && (
          <div
            className="px-4 py-2.5 border-b text-xs flex flex-wrap items-center justify-between gap-3 shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
          >
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-1.5 cursor-pointer font-medium">
                <input
                  type="checkbox"
                  checked={trayConfig.reminderEnabled}
                  onChange={(e) =>
                    void handleUpdateTrayConfig({ reminderEnabled: e.target.checked })
                  }
                  className="accent-blue-600 cursor-pointer"
                />
                <span>开启下班前日报自动预热提醒</span>
              </label>

              <label className="flex items-center gap-1.5">
                <span style={{ color: 'var(--text-muted)' }}>工作日提醒时间（周一至周五）：</span>
                <input
                  type="time"
                  value={trayConfig.reminderTime}
                  onChange={(e) =>
                    void handleUpdateTrayConfig({ reminderTime: e.target.value || '17:50' })
                  }
                  className="px-2 py-0.5 rounded border text-xs font-editor-mono"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </label>
            </div>

            <label
              className="flex items-center gap-1.5 cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
              title="开启后点击窗口右上角关闭按钮将最小化到右下角系统托盘，随时可通过托盘菜单记速记或接提醒"
            >
              <input
                type="checkbox"
                checked={trayConfig.closeToTray}
                onChange={(e) => void handleUpdateTrayConfig({ closeToTray: e.target.checked })}
                className="accent-blue-600 cursor-pointer"
              />
              <span>关闭主窗口时最小化常驻到系统托盘</span>
            </label>
          </div>
        )}

        {/* 日期与数据源过滤工具条 */}
        <div
          className="px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {(reportMode === 'weekly_from_saved'
              ? ([
                  ['thisWeek', '本周'],
                  ['thisMonth', '本月'],
                  ['lastMonth', '上月'],
                  ['thisQuarter', '本季度'],
                ] as [DatePreset, string][])
              : ([
                  ['today', '今天'],
                  ['yesterday', '昨天'],
                  ['thisWeek', '本周'],
                  ['last7days', '近 7 天'],
                ] as [DatePreset, string][])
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

            <button
              type="button"
              onClick={handleToggleWeeklyMode}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md border font-medium cursor-pointer hover:opacity-85"
              style={
                reportMode === 'weekly_from_saved'
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      borderColor: 'var(--accent-primary)',
                      color: 'var(--accent-primary)',
                    }
                  : { borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }
              }
              title="读取工作区 daily/ 与 weekly/ 目录下已保存归档，一键合成周报、月度总结或季度晋升述职"
            >
              <CalendarRange className="w-3.5 h-3.5" />
              <span>
                {reportMode === 'weekly_from_saved'
                  ? '← 返回对话/Git采集'
                  : '周报 / 月报 / 季度述职合成'}
              </span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {reportMode === 'daily_from_sources' ? (
              <>
                {PRIMARY_SOURCES.map((src) => {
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
                  onClick={() => setShowGitRootsPanel((v) => !v)}
                  className="flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] cursor-pointer hover:opacity-85"
                  style={{
                    borderColor: showGitRootsPanel ? '#059669' : 'var(--border-subtle)',
                    color: showGitRootsPanel ? '#059669' : 'var(--text-muted)',
                  }}
                  title="查看或自定义本地 Git 仓库扫描根目录（仅采集本人 git config 邮箱/姓名的提交）"
                >
                  <GitBranch className="w-3 h-3" />
                  <span>Git 目录({gitRoots.length})</span>
                </button>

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
              </>
            ) : (
              <button
                type="button"
                onClick={() => void runLoadSavedReports()}
                disabled={loadingSavedReports}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85 disabled:opacity-50"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingSavedReports ? 'animate-spin' : ''}`} />
                <span>{loadingSavedReports ? '读取中...' : '刷新历史日报'}</span>
              </button>
            )}
          </div>
        </div>

        {/* 本地 Git 扫描根目录配置条 */}
        {showGitRootsPanel && reportMode === 'daily_from_sources' && (
          <div
            className="px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
          >
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span className="font-medium shrink-0">Git 扫描根目录（仅采集本人提交）：</span>
              {gitRoots.length === 0 ? (
                <span style={{ color: 'var(--text-muted)' }}>未配置目录</span>
              ) : (
                gitRoots.map((root) => (
                  <span
                    key={root}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-editor-mono text-[10px]"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <span>{root}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveGitRoot(root)}
                      className="hover:text-red-500 cursor-pointer"
                      title={`移除 ${root}`}
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={newGitRootInput}
                onChange={(e) => setNewGitRootInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddGitRoot();
                }}
                placeholder="添加代码根目录，如 D:\project"
                className="w-48 px-2 py-0.5 rounded border font-editor-mono text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
              <button
                type="button"
                onClick={handleAddGitRoot}
                className="px-2 py-0.5 rounded border cursor-pointer hover:opacity-85"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                添加
              </button>
              <button
                type="button"
                onClick={() => void handleResetGitRoots()}
                className="px-2 py-0.5 rounded border cursor-pointer hover:opacity-85"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                恢复默认
              </button>
            </div>
          </div>
        )}

        {/* 主体左右分栏 */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
          {/* 左侧：按项目分组的对话/Git素材列表 或 历史日报列表 */}
          <section
            className="lg:col-span-5 border-b lg:border-b-0 lg:border-r flex flex-col min-h-0"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {reportMode === 'weekly_from_saved' ? (
              <>
                <div
                  className="px-3.5 py-2 border-b space-y-2 shrink-0"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className="inline-flex rounded-lg border p-0.5"
                      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                    >
                      {(
                        [
                          ['weekly', '周报合成'],
                          ['monthly', '月度总结'],
                          ['review', '季度晋升述职'],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => handleSwitchPeriodSynthKind(k)}
                          className="px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer"
                          style={
                            periodSynthKind === k
                              ? {
                                  backgroundColor: 'var(--accent-primary)',
                                  color: 'var(--accent-fg)',
                                }
                              : { color: 'var(--text-muted)' }
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedSavedPaths(new Set(savedReports.map((r) => r.filePath)))
                        }
                        className="underline cursor-pointer"
                        style={{ color: 'var(--accent-primary)' }}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedSavedPaths(new Set())}
                        className="underline cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        清空
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold">
                      历史归档（已选 {selectedSavedReportItems.length}/{savedReports.length} 篇）
                    </span>
                    <label
                      className="flex items-center gap-1 cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                      title="合月报/季度述职时，若某周已有周报，自动跳过已被周报覆盖的散装日报以节省字数并消除重复"
                    >
                      <input
                        type="checkbox"
                        checked={preferWeeklyRollup}
                        onChange={(e) => handleTogglePreferWeeklyRollup(e.target.checked)}
                        className="accent-blue-600 cursor-pointer"
                      />
                      <span>优先用周报代替已覆盖日报</span>
                    </label>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto thin-scroll p-3 space-y-2.5">
                  {savedReports.length === 0 ? (
                    <div
                      className="rounded-xl border border-dashed p-5 text-center space-y-2"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        在所选范围（{dateLabel}）的 daily/ 与 weekly/ 目录下未找到历史归档
                      </p>
                      <p>
                        可点击上方「本月 / 上月 / 本季度」切换范围，或切回「返回对话/Git采集」生成日报。
                      </p>
                    </div>
                  ) : (
                    savedReports.map((item) => {
                      const checked = selectedSavedPaths.has(item.filePath);
                      const isWeeklyItem = item.kind === 'weekly';
                      return (
                        <label
                          key={item.filePath}
                          className="block rounded-xl border p-3 cursor-pointer space-y-1.5"
                          style={{
                            borderColor: checked ? 'var(--accent-primary)' : 'var(--border-subtle)',
                            backgroundColor: checked ? 'var(--bg-canvas)' : 'transparent',
                            opacity: checked ? 1 : 0.65,
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSavedReport(item.filePath)}
                                className="accent-blue-600 cursor-pointer shrink-0"
                              />
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                                style={
                                  isWeeklyItem
                                    ? {
                                        backgroundColor: 'rgba(124, 58, 237, 0.14)',
                                        color: '#7c3aed',
                                      }
                                    : {
                                        backgroundColor: 'var(--accent-soft)',
                                        color: 'var(--accent-primary)',
                                      }
                                }
                              >
                                {isWeeklyItem ? '周报' : '日报'}
                              </span>
                              <span className="font-medium truncate">{item.fileName}</span>
                              {item.coveredByWeekly && (
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10px] shrink-0"
                                  style={{
                                    backgroundColor: 'var(--bg-sidebar)',
                                    color: 'var(--text-muted)',
                                  }}
                                >
                                  已含在周报
                                </span>
                              )}
                            </div>
                            <span
                              className="text-[10px] font-editor-mono shrink-0"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {item.charCount} 字
                            </span>
                          </div>
                          <div
                            className="text-[11px] line-clamp-2 leading-relaxed pl-5"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {item.markdown
                              .replace(/^#\s+.*$/gm, '')
                              .replace(/\s+/g, ' ')
                              .trim()
                              .slice(0, 120) || '（无摘要预览）'}
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </>
            ) : (
              <>
            <div
              className="px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
            >
              <span className="font-semibold">
                工作记录（已选 {selectedIds.size}/{workConversationIds.length}）
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set(workConversationIds))}
                  className="underline cursor-pointer"
                  style={{ color: 'var(--accent-primary)' }}
                >
                  全选工作项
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
            </div>

            <div className="flex-1 overflow-y-auto thin-scroll p-3 space-y-3">
              {workProjectGroups.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed p-5 text-center space-y-2"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                    {conversations.length > 0
                      ? `所选日期（${dateLabel}）的对话均已归类为非工作项`
                      : `所选日期（${dateLabel}）暂未扫描到对话记录`}
                  </p>
                  <p>
                    {conversations.length > 0
                      ? '可展开下方「已排除非工作项」核对或恢复。'
                      : '可切换「昨天 / 近 7 天」查看历史会话。'}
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
                workProjectGroups.map((group) => {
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
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            {group.conversations.length} 会话 · {group.totalTurns} 轮
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              excludeProjectPermanently(group.projectName, group.conversations)
                            }
                            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer hover:opacity-85"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              color: 'var(--text-muted)',
                              backgroundColor: 'var(--bg-canvas)',
                            }}
                            title={`将「${group.projectName}」设为非工作项目，今后自动忽略`}
                          >
                            <EyeOff className="w-2.5 h-2.5" />
                            <span>非工作</span>
                          </button>
                        </div>
                      </div>

                      <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                        {group.conversations.map((conv) => {
                          const badge = sourceBadgeStyle(conv.source);
                          const checked = selectedIds.has(conv.id);
                          const isEditing = editingProjectConvId === conv.id;

                          return (
                            <div
                              key={conv.id}
                              className="p-2.5 flex items-start gap-2"
                              style={{
                                backgroundColor: checked ? 'var(--bg-canvas)' : 'transparent',
                                opacity: checked ? 1 : 0.6,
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

                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingProjectConvId(conv.id);
                                      setEditingProjectValue(conv.projectName);
                                    }}
                                    className="p-1 rounded hover:opacity-80 cursor-pointer shrink-0"
                                    style={{ color: 'var(--text-muted)' }}
                                    title="修改归属项目名称"
                                  >
                                    <Pencil className="w-3 h-3" />
                                  </button>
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

              {/* 已自动排除的非工作项目 / 个人杂项折叠管理区 */}
              <div
                className="rounded-xl border overflow-hidden"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-sidebar)',
                }}
              >
                <button
                  type="button"
                  onClick={() => setShowExcludedDrawer((v) => !v)}
                  className="w-full px-3 py-2 flex items-center justify-between gap-2 text-[11px] cursor-pointer hover:opacity-85"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    {showExcludedDrawer ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                    <EyeOff className="w-3 h-3" />
                    <span>
                      已自动排除的非工作项（{excludedConversations.length} 条 · {excludedProjects.length} 个屏蔽项目）
                    </span>
                  </span>
                  <span className="underline">{showExcludedDrawer ? '收起' : '管理'}</span>
                </button>

                {showExcludedDrawer && (
                  <div
                    className="px-3 py-2.5 border-t space-y-2.5 text-[11px]"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={filterNonWorkTopics}
                        onChange={(e) => toggleFilterNonWork(e.target.checked)}
                        className="accent-blue-600 cursor-pointer"
                      />
                      <span>自动过滤个人/工具类杂项（如模拟器、代理、客户端插件等）</span>
                    </label>

                    <div className="space-y-1.5">
                      <div style={{ color: 'var(--text-muted)' }}>永久排除的非工作项目（点击 × 恢复）：</div>
                      <div className="flex flex-wrap gap-1.5">
                        {excludedProjects.map((proj) => (
                          <span
                            key={proj}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px]"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-sidebar)',
                            }}
                          >
                            <span>{proj}</span>
                            <button
                              type="button"
                              onClick={() => restoreExcludedProject(proj)}
                              className="hover:text-red-500 cursor-pointer"
                              title={`恢复「${proj}」`}
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-1.5 pt-0.5">
                        <input
                          type="text"
                          value={newExcludedInput}
                          onChange={(e) => setNewExcludedInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddExcludedProject();
                          }}
                          placeholder="输入非工作项目名回车添加..."
                          className="flex-1 px-2 py-1 rounded border text-[11px]"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            borderColor: 'var(--border-subtle)',
                          }}
                        />
                        <button
                          type="button"
                          onClick={handleAddExcludedProject}
                          className="px-2 py-1 rounded border text-[11px] cursor-pointer hover:opacity-85"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          添加
                        </button>
                      </div>
                    </div>

                    {excludedConversations.length > 0 && (
                      <div
                        className="border-t pt-2 space-y-1.5"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <div style={{ color: 'var(--text-muted)' }}>
                          本次已跳过（如需临时纳入可单独勾选）：
                        </div>
                        {excludedConversations.map((conv) => {
                          const checked = selectedIds.has(conv.id);
                          const badge = sourceBadgeStyle(conv.source);
                          return (
                            <label
                              key={conv.id}
                              className="flex items-center gap-2 py-0.5 cursor-pointer opacity-80 hover:opacity-100"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleConversation(conv.id)}
                                className="accent-blue-600 cursor-pointer shrink-0"
                              />
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] shrink-0"
                                style={{ backgroundColor: badge.bg, color: badge.color }}
                              >
                                {conv.projectName}
                              </span>
                              <span className="truncate">{conv.title}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
              </>
            )}
          </section>

          {/* 右侧：极简一键生成 + 脱敏预览 + 日报结果 */}
          <section className="lg:col-span-7 flex flex-col min-h-0">
            {/* 顶部模板与 Tab 栏 */}
            <div
              className="px-4 py-2 border-b space-y-2 shrink-0"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={templateId}
                    onChange={(e) => setTemplateId(e.target.value as DailyTemplateId)}
                    aria-label="日报风格模板"
                    className="px-2 py-1 rounded-md border text-xs cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <option value="project_compact">极简项目日报·无明日计划（推荐）</option>
                    <option value="project_detailed">精简项目日报·含排查根因</option>
                    <option value="weekly_review">按项目周期周报</option>
                  </select>

                  <select
                    value={maxChars}
                    onChange={(e) => setMaxChars(Number(e.target.value))}
                    aria-label="素材字数预算"
                    className="px-2 py-1 rounded-md border text-xs cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <option value={8000}>素材预算 8K</option>
                    <option value={16000}>素材预算 16K</option>
                    <option value={28000}>素材预算 28K</option>
                  </select>
                </div>

                <div
                  className="flex items-center gap-1 rounded-lg p-0.5 border"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                >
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
                    1. 素材与脱敏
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
                    <span>2. 生成结果</span>
                    {reportDraft.trim().length > 0 && (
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
                    <span>隐私脱敏</span>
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
                        className="px-2 py-0.5 rounded border text-[11px] flex-1 min-w-[130px]"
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
                <div className="px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
                  <div className="flex flex-wrap items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                    {reportMode === 'weekly_from_saved' ? (
                      <span>
                        已汇总 <strong>{selectedSavedReportItems.length}</strong> 篇历史归档 · 目标：
                        <strong>{reportKindLabel}</strong> ·{' '}
                        <strong className="font-editor-mono">{promptText.length}</strong> 字
                      </span>
                    ) : (
                      <span>
                        <strong>{promptResult?.projectCount ?? 0}</strong> 个项目 ·{' '}
                        <strong>{promptResult?.conversationCount ?? 0}</strong> 条记录 ·{' '}
                        <strong className="font-editor-mono">{promptText.length}</strong> 字
                      </span>
                    )}
                    {buildingPrompt && <span>更新中...</span>}
                  </div>
                  {promptResult && promptResult.totalRedactions > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 font-medium">
                      已脱敏 {promptResult.totalRedactions} 处（
                      {promptResult.redactionBreakdown.map((b) => `${b.category} ${b.count}`).join(' · ')}）
                    </span>
                  )}
                </div>

                <div className="px-4 pb-2 shrink-0">
                  <input
                    type="text"
                    value={customInstruction}
                    onChange={(e) => setCustomInstruction(e.target.value)}
                    placeholder="可选补充要求（例如：只保留公司项目，控制在 300 字内）"
                    className="w-full px-2.5 py-1 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                </div>

                <div className="flex-1 min-h-0 px-4 pb-2.5">
                  <textarea
                    value={promptText}
                    onChange={(e) => setPromptText(e.target.value)}
                    className="w-full h-full p-3 rounded-xl border font-editor-mono text-xs leading-relaxed resize-none focus:outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                    placeholder="脱敏后的日报 Prompt 将显示在这里..."
                  />
                </div>

                {/* 底部一键本地直连 + 网页端双通道操作区 */}
                <div
                  className="px-4 py-2.5 border-t space-y-2 shrink-0"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
                >
                  {/* 统一一键生成引擎栏 */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={genPrefs.mode}
                        onChange={(e) => {
                          setWaitingWebTarget(null);
                          updateGenPrefs({ mode: e.target.value as UnifiedGeneratorMode });
                        }}
                        aria-label="选择一键生成引擎"
                        className="px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      >
                        <option value="web_gemini">网页端 Gemini 一键托管（不耗编程额度·推荐）</option>
                        <option value="web_chatgpt">网页端 ChatGPT 一键托管（不耗编程额度）</option>
                        <option value="openai_api">本地网关 / OpenAI API（零弹窗 3 秒直出）</option>
                        <option value="gemini_api">Gemini 官方 API（零弹窗 3 秒直出）</option>
                        {providers
                          .filter((p) => p.id.endsWith('_cli'))
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                              {!p.available ? '（未安装）' : ''}
                            </option>
                          ))}
                      </select>

                      {(genPrefs.mode === 'codex_cli' ||
                        genPrefs.mode === 'claude_cli' ||
                        genPrefs.mode === 'gemini_cli') && (
                        <input
                          type="text"
                          value={genPrefs.cliModel}
                          onChange={(e) => updateGenPrefs({ cliModel: e.target.value })}
                          placeholder="指定模型（可留空）"
                          title="可选：覆盖 CLI 默认模型名（例如 sonnet / gpt-5.4 / gemini-2.5-flash）"
                          className="w-32 px-2 py-1 rounded-lg border text-[11px]"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            borderColor: 'var(--border-subtle)',
                          }}
                        />
                      )}

                      <label
                        className="flex items-center gap-1 cursor-pointer text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                        title="勾选后，生成或网页端自动回传完毕会直接保存并打开今日日报"
                      >
                        <input
                          type="checkbox"
                          checked={genPrefs.autoSaveAfterGenerate}
                          onChange={(e) =>
                            updateGenPrefs({ autoSaveAfterGenerate: e.target.checked })
                          }
                          className="accent-blue-600 cursor-pointer"
                        />
                        <span>完成后直接保存打开</span>
                      </label>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {waitingWebTarget && (
                        <>
                          {latestDiagnosticSummary &&
                            ((liveBridgeProgress &&
                              ['failed', 'timeout'].includes(liveBridgeProgress.stage)) ||
                              waitingElapsedSec >= 25) && (
                              <button
                                type="button"
                                onClick={() => void handleCopyDiagnostic()}
                                className="px-2.5 py-1.5 rounded-lg border border-amber-500/50 bg-amber-500/10 cursor-pointer text-[11px] flex items-center gap-1"
                                title="复制脱敏 DOM 诊断摘要（不含任何正文或提示词）"
                              >
                                {copiedDiag ? (
                                  <Check className="w-3 h-3 text-emerald-500" />
                                ) : (
                                  <ClipboardCopy className="w-3 h-3 text-amber-600" />
                                )}
                                <span>{copiedDiag ? '已复制诊断' : '复制脱敏诊断'}</span>
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={() => {
                              setWaitingWebTarget(null);
                              setWaitingStartedAt(null);
                              setWaitingElapsedSec(0);
                            }}
                            className="px-2.5 py-1.5 rounded-lg border cursor-pointer text-[11px]"
                            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                          >
                            取消等待
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleOneClickGenerate()}
                        disabled={
                          generatingDirect ||
                          !hasSelectedMaterial ||
                          !promptText.trim() ||
                          (selectedProviderMeta && !selectedProviderMeta.available)
                        }
                        className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                        style={{
                          backgroundColor: 'var(--accent-primary)',
                          color: 'var(--accent-fg)',
                        }}
                      >
                        {generatingDirect ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>正在生成{reportKindLabel}...</span>
                          </>
                        ) : waitingWebTarget ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span className="max-w-[260px] truncate">
                              {liveBridgeProgress && liveBridgeProgress.target === waitingWebTarget
                                ? liveBridgeProgress.message
                                : `等待网页端 ${waitingWebTarget === 'chatgpt' ? 'ChatGPT' : 'Gemini'} 自动回传...`}
                            </span>
                          </>
                        ) : (
                          <>
                            <Zap className="w-3.5 h-3.5" />
                            <span>一键生成{reportKindLabel}并自动回填</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {/* 当选中 API / 本地网关时展开紧凑参数栏 */}
                  {genPrefs.mode === 'openai_api' && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 pt-0.5">
                      <input
                        type="text"
                        value={genPrefs.openaiBaseUrl}
                        onChange={(e) => updateGenPrefs({ openaiBaseUrl: e.target.value })}
                        placeholder="Base URL，如 http://127.0.0.1:8788/v1"
                        className="px-2 py-1 rounded border text-[11px]"
                        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                      />
                      <input
                        type="password"
                        value={genPrefs.openaiApiKey}
                        onChange={(e) => updateGenPrefs({ openaiApiKey: e.target.value })}
                        placeholder="API Key（本地无鉴权可留空）"
                        className="px-2 py-1 rounded border text-[11px]"
                        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                      />
                      <input
                        type="text"
                        value={genPrefs.openaiModel}
                        onChange={(e) => updateGenPrefs({ openaiModel: e.target.value })}
                        placeholder="模型名，如 deepseek-v4.1-flash"
                        className="px-2 py-1 rounded border text-[11px]"
                        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                      />
                    </div>
                  )}

                  {genPrefs.mode === 'gemini_api' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-0.5">
                      <input
                        type="password"
                        value={genPrefs.geminiApiKey}
                        onChange={(e) => updateGenPrefs({ geminiApiKey: e.target.value })}
                        placeholder="填入 Google AI Studio 免费 Gemini API Key"
                        className="px-2 py-1 rounded border text-[11px]"
                        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                      />
                      <input
                        type="text"
                        value={genPrefs.geminiModel}
                        onChange={(e) => updateGenPrefs({ geminiModel: e.target.value })}
                        placeholder="模型名，如 gemini-2.5-flash"
                        className="px-2 py-1 rounded border text-[11px]"
                        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                      />
                    </div>
                  )}

                  {selectedProviderMeta && !selectedProviderMeta.available && (
                    <div className="text-[11px] text-amber-600">{selectedProviderMeta.detail}</div>
                  )}

                  {/* 快捷辅助按钮栏 */}
                  <div
                    className="pt-1.5 border-t flex flex-wrap items-center justify-between gap-2 text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <label className="flex items-center gap-1 cursor-pointer" style={{ color: 'var(--text-muted)' }}>
                      <input
                        type="checkbox"
                        checked={autoSubmitWeb}
                        onChange={(e) => setAutoSubmitWeb(e.target.checked)}
                        className="accent-blue-600 cursor-pointer"
                      />
                      <span>网页端伴侣插件自动发送并自动监听回传</span>
                    </label>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopyPrompt()}
                        disabled={!promptText.trim()}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                      >
                        <ClipboardCopy className="w-3 h-3" />
                        <span>仅复制</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSendToWeb('chatgpt', autoSubmitWeb)}
                        disabled={!hasSelectedMaterial || !promptText.trim()}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: '#10a37f', color: '#0f9d76', backgroundColor: 'rgba(16, 163, 127, 0.08)' }}
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>网页端 GPT</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSendToWeb('gemini', autoSubmitWeb)}
                        disabled={!hasSelectedMaterial || !promptText.trim()}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: 'var(--accent-primary)', color: 'var(--accent-primary)', backgroundColor: 'var(--accent-soft)' }}
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>网页端 Gemini</span>
                      </button>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
                  <span style={{ color: 'var(--text-muted)' }}>
                    {lastGenerateMeta
                      ? `来源：${lastGenerateMeta} · 共 ${reportDraft.length} 字`
                      : '点击「一键生成并自动回填」或网页插件回传后，日报将自动出现在这里。'}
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
                    placeholder={`# 工作日报（${dateLabel}）\n\n## 项目名称\n- 完成核心功能开发与验证。`}
                  />
                </div>

                <div
                  className="px-4 py-3 border-t flex flex-wrap items-center justify-between gap-2 shrink-0"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
                >
                  <span className="text-[11px] font-editor-mono truncate" style={{ color: 'var(--text-muted)' }}>
                    保存位置：{reportFolderLabel}/{dateLabel}-{reportKindLabel}.md
                  </span>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopyImPlainDraft()}
                      disabled={!reportDraft.trim()}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40"
                      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                      title="转换为干净编号汇报纯文本，适合直接粘贴微信/企微/飞书"
                    >
                      <ClipboardCopy className="w-3.5 h-3.5" />
                      <span>复制 IM 纯文本</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenImPublish(reportDraft, dateLabel, isWeeklyOutput)}
                      disabled={!reportDraft.trim()}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40"
                      style={{
                        borderColor: 'var(--accent-primary)',
                        color: 'var(--accent-primary)',
                        backgroundColor: 'var(--accent-soft)',
                      }}
                      title="一键投递到企业微信 / 飞书卡片 / 钉钉 / 自定义日报接口"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>投递到 IM / 日报系统</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOneClickGenerate()}
                      disabled={generatingDirect || !hasSelectedMaterial}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40"
                      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${generatingDirect ? 'animate-spin' : ''}`} />
                      <span>重新生成</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveReport()}
                      disabled={savingReport || !reportDraft.trim()}
                      className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg font-medium cursor-pointer hover:opacity-90 disabled:opacity-40"
                      style={{
                        backgroundColor: 'var(--accent-primary)',
                        color: 'var(--accent-fg)',
                      }}
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>
                        {savingReport
                          ? '保存中...'
                          : `保存为${reportKindLabel}并打开`}
                      </span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

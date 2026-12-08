import { invoke } from '@tauri-apps/api/core';
import type {
  ActivityInsightsSummary,
  AllQuotasSummary,
  ArchiveReportItem,
  ConversationSource,
  DailyBridgeInfo,
  DailyConversation,
  DailyPromptResult,
  DailyRedactionConfig,
  DailyScanResult,
  DailyTemplateId,
  DetectedGeneratorProvider,
  DirectGenerateResult,
  DirectGeneratorProviderId,
  ImPublishPayload,
  ImPublishResult,
  QuickMemoEntry,
  ReportOutputKind,
  SavedDailyReportItem,
  TrayReminderConfig,
} from '@/core/models';
import { isTauriRuntime } from '@/services/platform';

export type DatePreset =
  | 'today'
  | 'yesterday'
  | 'thisWeek'
  | 'last7days'
  | 'thisMonth'
  | 'lastMonth'
  | 'thisQuarter';

export interface ProjectConversationGroup {
  projectName: string;
  conversations: DailyConversation[];
  totalTurns: number;
  totalChars: number;
}

export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getPresetDateRange(
  preset: DatePreset,
  now: Date = new Date(),
): { startDate: string; endDate: string } {
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === 'today') {
    const day = formatLocalDate(base);
    return { startDate: day, endDate: day };
  }
  if (preset === 'yesterday') {
    const y = new Date(base);
    y.setDate(y.getDate() - 1);
    const day = formatLocalDate(y);
    return { startDate: day, endDate: day };
  }
  if (preset === 'thisWeek') {
    const dayOfWeek = base.getDay();
    const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const monday = new Date(base);
    monday.setDate(monday.getDate() - diffToMonday);
    return { startDate: formatLocalDate(monday), endDate: formatLocalDate(base) };
  }
  if (preset === 'thisMonth') {
    const first = new Date(base.getFullYear(), base.getMonth(), 1);
    return { startDate: formatLocalDate(first), endDate: formatLocalDate(base) };
  }
  if (preset === 'lastMonth') {
    const first = new Date(base.getFullYear(), base.getMonth() - 1, 1);
    const last = new Date(base.getFullYear(), base.getMonth(), 0);
    return { startDate: formatLocalDate(first), endDate: formatLocalDate(last) };
  }
  if (preset === 'thisQuarter') {
    const qStartMonth = Math.floor(base.getMonth() / 3) * 3;
    const first = new Date(base.getFullYear(), qStartMonth, 1);
    return { startDate: formatLocalDate(first), endDate: formatLocalDate(base) };
  }
  const start = new Date(base);
  start.setDate(start.getDate() - 6);
  return { startDate: formatLocalDate(start), endDate: formatLocalDate(base) };
}

export function formatDateRangeLabel(startDate: string, endDate: string): string {
  return startDate === endDate ? startDate : `${startDate}_${endDate}`;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K`;
  }
  return String(Math.round(tokens));
}

export const DEFAULT_EXCLUDED_PROJECTS: string[] = [
  'show-work',
  'show-worker',
  'workbuddy2api-hub',
  'vpn',
  'person',
  'templates',
];

const PERSONAL_TOPIC_REGEX =
  /\b(mumu|clash|proxifier|powertools|workbuddy|workbuddy2api|showworker|show-work|show-worker|antigravity\s*tools)\b|下雪特效|输入框下雪|三步法|google_ai_ultra|魔戒|上外网|代理软件|模拟器代理/i;

export function isExcludedProjectName(
  projectName: string,
  excludedProjects: string[],
): boolean {
  const target = projectName.trim().toLowerCase();
  if (!target) return false;
  return excludedProjects.some((item) => item.trim().toLowerCase() === target);
}

export function isNonWorkConversation(
  conv: DailyConversation,
  effectiveProject: string,
  excludedProjects: string[],
  filterPersonalTopics = true,
): boolean {
  if (isExcludedProjectName(effectiveProject, excludedProjects)) {
    return true;
  }
  if (!filterPersonalTopics) {
    return false;
  }
  const haystack = `${effectiveProject} ${conv.title} ${conv.preview}`;
  return PERSONAL_TOPIC_REGEX.test(haystack);
}

export function groupConversationsByProject(
  conversations: DailyConversation[],
  projectOverrides: Record<string, string> = {},
): ProjectConversationGroup[] {
  const map = new Map<string, DailyConversation[]>();

  for (const conv of conversations) {
    const effectiveProject = (projectOverrides[conv.id] ?? conv.projectName).trim() || '通用 / 未归类';
    const nextConv =
      effectiveProject === conv.projectName
        ? conv
        : { ...conv, projectName: effectiveProject };
    const list = map.get(effectiveProject) ?? [];
    list.push(nextConv);
    map.set(effectiveProject, list);
  }

  const groups: ProjectConversationGroup[] = Array.from(map.entries()).map(
    ([projectName, list]) => {
      const sorted = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        projectName,
        conversations: sorted,
        totalTurns: sorted.reduce((acc, c) => acc + c.turnCount, 0),
        totalChars: sorted.reduce((acc, c) => acc + c.charCount, 0),
      };
    },
  );

  groups.sort((a, b) => {
    const aUnclassified = a.projectName.includes('未归类');
    const bUnclassified = b.projectName.includes('未归类');
    if (aUnclassified !== bUnclassified) {
      return aUnclassified ? 1 : -1;
    }
    return b.conversations.length - a.conversations.length || a.projectName.localeCompare(b.projectName);
  });

  return groups;
}

export async function getDefaultGitRoots(): Promise<string[]> {
  if (!isTauriRuntime) return [];
  return invoke<string[]>('daily_default_git_roots');
}

export async function scanDailyConversations(
  startDate: string,
  endDate: string,
  sources: ConversationSource[],
  gitRoots?: string[],
  workspaceRoot?: string,
): Promise<DailyScanResult> {
  if (!isTauriRuntime) {
    return {
      startDate,
      endDate,
      conversations: [],
      stats: [
        {
          source: 'antigravity',
          count: 0,
          note: '浏览器预览模式无法访问本机对话目录，请在桌面端运行',
        },
      ],
    };
  }
  return invoke<DailyScanResult>('daily_scan_conversations', {
    startDate,
    endDate,
    sources,
    gitRoots: gitRoots && gitRoots.length > 0 ? gitRoots : null,
    workspaceRoot: workspaceRoot?.trim() || null,
  });
}

export async function buildDailyPrompt(params: {
  dateLabel: string;
  templateId: DailyTemplateId;
  maxChars: number;
  customInstruction?: string;
  redaction: DailyRedactionConfig;
  conversations: DailyConversation[];
}): Promise<DailyPromptResult> {
  if (!isTauriRuntime) {
    return {
      prompt: '浏览器预览模式下暂不支持生成本机日报 Prompt。',
      charCount: 0,
      projectCount: 0,
      conversationCount: 0,
      totalRedactions: 0,
      redactionBreakdown: [],
      truncated: false,
    };
  }
  return invoke<DailyPromptResult>('daily_build_prompt', {
    payload: {
      dateLabel: params.dateLabel,
      templateId: params.templateId,
      maxChars: params.maxChars,
      customInstruction: params.customInstruction?.trim() || null,
      redaction: params.redaction,
      conversations: params.conversations,
    },
  });
}

export async function getDailyQuotas(): Promise<AllQuotasSummary | null> {
  if (!isTauriRuntime) return null;
  return invoke<AllQuotasSummary>('daily_get_quotas');
}

export async function detectGeneratorProviders(): Promise<DetectedGeneratorProvider[]> {
  if (!isTauriRuntime) return [];
  return invoke<DetectedGeneratorProvider[]>('daily_detect_providers');
}

export async function generateDailyReportDirect(params: {
  provider: DirectGeneratorProviderId;
  prompt: string;
  model?: string;
  apiBaseUrl?: string;
  apiKey?: string;
}): Promise<DirectGenerateResult> {
  return invoke<DirectGenerateResult>('daily_generate_report', {
    payload: {
      provider: params.provider,
      prompt: params.prompt,
      model: params.model?.trim() || null,
      apiBaseUrl: params.apiBaseUrl?.trim() || null,
      apiKey: params.apiKey?.trim() || null,
    },
  });
}

export async function getDailyBridgeInfo(): Promise<DailyBridgeInfo | null> {
  if (!isTauriRuntime) return null;
  return invoke<DailyBridgeInfo>('daily_get_bridge_info');
}

export interface QueuedWebPromptResult {
  promptId: string;
  target: string;
  reusedExistingTab?: boolean;
}

export async function queueWebPrompt(params: {
  target: 'gemini' | 'chatgpt';
  dateLabel: string;
  prompt: string;
  autoSubmit: boolean;
  autoReturn?: boolean;
  openBrowser: boolean;
  taskKind?: 'daily_report' | 'inline_ai';
  requestId?: string;
}): Promise<QueuedWebPromptResult | null> {
  if (!isTauriRuntime) return null;
  return invoke<QueuedWebPromptResult>('daily_queue_gemini_prompt', {
    target: params.target,
    dateLabel: params.dateLabel,
    prompt: params.prompt,
    autoSubmit: params.autoSubmit,
    autoReturn: params.autoReturn ?? params.autoSubmit,
    openBrowser: params.openBrowser,
    taskKind: params.taskKind ?? 'daily_report',
    requestId: params.requestId ?? null,
  });
}

export async function openWebTargetFallback(target: 'gemini' | 'chatgpt'): Promise<void> {
  if (!isTauriRuntime) return;
  const url = target === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app';
  await invoke('open_external_url', { url });
}

export async function saveDailyReport(
  workspaceRoot: string,
  dateLabel: string,
  markdownContent: string,
  reportKind: ReportOutputKind = 'daily',
): Promise<string> {
  return invoke<string>('daily_save_report', {
    workspaceRoot,
    dateLabel,
    markdownContent,
    reportKind,
  });
}

export async function loadSavedDailyReports(
  workspaceRoot: string,
  startDate: string,
  endDate: string,
): Promise<SavedDailyReportItem[]> {
  if (!isTauriRuntime || !workspaceRoot) return [];
  return invoke<SavedDailyReportItem[]>('daily_load_saved_reports', {
    workspaceRoot,
    startDate,
    endDate,
  });
}

export async function loadPeriodArchives(
  workspaceRoot: string,
  startDate: string,
  endDate: string,
): Promise<ArchiveReportItem[]> {
  if (!isTauriRuntime || !workspaceRoot) return [];
  return invoke<ArchiveReportItem[]>('daily_load_period_archives', {
    workspaceRoot,
    startDate,
    endDate,
  });
}

export async function listQuickMemos(
  workspaceRoot: string,
  date: string,
): Promise<QuickMemoEntry[]> {
  if (!isTauriRuntime || !workspaceRoot) return [];
  return invoke<QuickMemoEntry[]>('daily_list_memos', { workspaceRoot, date });
}

export async function addQuickMemo(params: {
  workspaceRoot: string;
  date: string;
  projectName: string;
  content: string;
}): Promise<QuickMemoEntry[]> {
  if (!isTauriRuntime) return [];
  return invoke<QuickMemoEntry[]>('daily_add_memo', params);
}

export async function deleteQuickMemo(
  workspaceRoot: string,
  date: string,
  entryId: string,
): Promise<QuickMemoEntry[]> {
  if (!isTauriRuntime) return [];
  return invoke<QuickMemoEntry[]>('daily_delete_memo', {
    workspaceRoot,
    date,
    entryId,
  });
}

export async function getActivityInsights(params: {
  workspaceRoot: string;
  calendarDaysBack?: number;
  effortStartDate: string;
  effortEndDate: string;
  excludedProjects: string[];
  gitRoots?: string[];
}): Promise<ActivityInsightsSummary | null> {
  if (!isTauriRuntime || !params.workspaceRoot) return null;
  return invoke<ActivityInsightsSummary>('daily_get_activity_insights', {
    workspaceRoot: params.workspaceRoot,
    calendarDaysBack: params.calendarDaysBack ?? 84,
    effortStartDate: params.effortStartDate,
    effortEndDate: params.effortEndDate,
    excludedProjects: params.excludedProjects,
    gitRoots: params.gitRoots && params.gitRoots.length > 0 ? params.gitRoots : null,
  });
}

export async function getTrayReminderConfig(): Promise<TrayReminderConfig> {
  if (!isTauriRuntime) {
    return {
      reminderEnabled: false,
      reminderTime: '17:50',
      closeToTray: false,
    };
  }
  return invoke<TrayReminderConfig>('tray_get_config');
}

export async function saveTrayReminderConfig(
  config: TrayReminderConfig,
): Promise<TrayReminderConfig> {
  if (!isTauriRuntime) return config;
  return invoke<TrayReminderConfig>('tray_save_config', { config });
}

export async function quitAppNow(): Promise<void> {
  if (!isTauriRuntime) return;
  await invoke('app_quit_now');
}

export async function publishReportToIm(
  payload: ImPublishPayload,
): Promise<ImPublishResult> {
  return invoke<ImPublishResult>('daily_publish_to_im', { payload });
}

export async function openExtensionFolder(): Promise<string> {
  return invoke<string>('daily_open_extension_folder');
}

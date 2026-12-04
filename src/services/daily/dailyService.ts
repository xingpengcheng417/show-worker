import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import type {
  ConversationSource,
  DailyBridgeInfo,
  DailyConversation,
  DailyPromptResult,
  DailyRedactionConfig,
  DailyScanResult,
  DailyTemplateId,
} from '@/core/models';
import { isTauriRuntime } from '@/services/platform';

export type DatePreset = 'today' | 'yesterday' | 'last7days';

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
  const start = new Date(base);
  start.setDate(start.getDate() - 6);
  return { startDate: formatLocalDate(start), endDate: formatLocalDate(base) };
}

export function formatDateRangeLabel(startDate: string, endDate: string): string {
  return startDate === endDate ? startDate : `${startDate}_${endDate}`;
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

export async function scanDailyConversations(
  startDate: string,
  endDate: string,
  sources: ConversationSource[],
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

export async function getDailyBridgeInfo(): Promise<DailyBridgeInfo | null> {
  if (!isTauriRuntime) return null;
  return invoke<DailyBridgeInfo>('daily_get_bridge_info');
}

export async function queueGeminiPrompt(params: {
  dateLabel: string;
  prompt: string;
  autoSubmit: boolean;
  openBrowser: boolean;
}): Promise<void> {
  if (!isTauriRuntime) return;
  await invoke('daily_queue_gemini_prompt', {
    dateLabel: params.dateLabel,
    prompt: params.prompt,
    autoSubmit: params.autoSubmit,
    openBrowser: params.openBrowser,
  });
}

export async function importGptExportDialog(): Promise<number | null> {
  if (!isTauriRuntime) return null;
  const selected = await openDialog({
    directory: false,
    multiple: false,
    title: '选择 ChatGPT 导出的 conversations.json 文件',
    filters: [{ name: 'ChatGPT Export JSON', extensions: ['json'] }],
  });
  if (!selected || Array.isArray(selected)) {
    return null;
  }
  return invoke<number>('daily_import_gpt_json', { filePath: selected });
}

export async function addManualGptNote(params: {
  title: string;
  projectName: string;
  date: string;
  content: string;
}): Promise<DailyConversation> {
  return invoke<DailyConversation>('daily_add_manual_gpt', params);
}

export async function deleteGptSession(sessionId: string): Promise<boolean> {
  return invoke<boolean>('daily_delete_gpt_session', { sessionId });
}

export async function saveDailyReport(
  workspaceRoot: string,
  dateLabel: string,
  markdownContent: string,
): Promise<string> {
  return invoke<string>('daily_save_report', {
    workspaceRoot,
    dateLabel,
    markdownContent,
  });
}

export async function openExtensionFolder(): Promise<string> {
  return invoke<string>('daily_open_extension_folder');
}

export async function openWebUrl(url: string): Promise<void> {
  if (!isTauriRuntime) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  await invoke('open_external_url', { url });
}

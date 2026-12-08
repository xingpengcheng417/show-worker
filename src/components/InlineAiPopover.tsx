import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Check, ClipboardCopy, Loader2, CornerDownLeft, Sparkles, X } from 'lucide-react';
import type { DirectGeneratorProviderId, InlineAiBridgeResult } from '@/core/models';
import {
  formatLocalDate,
  generateDailyReportDirect,
  queueWebPrompt,
} from '@/services/daily/dailyService';
import { isTauriRuntime } from '@/services/platform';

const GENERATOR_PREFS_KEY = 'showworker:daily-generator-prefs:v2';

type InlineActionId = 'condense' | 'formal' | 'narrow_table' | 'mermaid' | 'translate';

const PRESET_ACTIONS: Array<{ id: InlineActionId; label: string; instruction: string }> = [
  {
    id: 'condense',
    label: '提炼汇报要点',
    instruction:
      '请将下方文本提炼为 1~4 条极简干练的技术汇报要点（使用一级无序列表 `- `，去掉冗余过程与口水话，只输出最终 Markdown，不要任何开场白）。',
  },
  {
    id: 'formal',
    label: '转正式技术表述',
    instruction:
      '请将下方口语化笔记改写为专业、克制、清晰的软件研发技术方案或纪要书面表述（保留全部客观事实与参数，只输出改写后的 Markdown，不要任何开场白）。',
  },
  {
    id: 'narrow_table',
    label: '整理为规范窄表',
    instruction:
      '请将下方内容整理为一张适配窄版心的标准 GFM Markdown 表格（严格控制在 3~5 列以内，表头简短，单格不超过 25 字，数值列右对齐 `---:`；只输出最终 Markdown 表格，不要开场白）。',
  },
  {
    id: 'mermaid',
    label: '生成 Mermaid 图',
    instruction:
      '请根据下方流程或调用关系描述，生成一段语法合法的 Mermaid 图表（仅使用 `flowchart LR` / `flowchart TD` 或 `sequenceDiagram`，含括号或特殊字符的节点标签务必用双引号包裹如 `A["节点 (说明)"]`；只输出 ```mermaid 代码块，不要解释）。',
  },
  {
    id: 'translate',
    label: '中英专业互译',
    instruction:
      '若下方文本主要为中文，请翻译为地道精准的英文技术文档表述；若主要为英文，请翻译为自然准确的中文技术表述（保留 Markdown 格式与代码标识符，只输出译文）。',
  },
];

interface SavedGenPrefs {
  mode: 'web_gemini' | 'web_chatgpt' | DirectGeneratorProviderId;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  geminiApiKey: string;
  geminiModel: string;
  cliModel: string;
}

function loadGenPrefs(): SavedGenPrefs {
  const fallback: SavedGenPrefs = {
    mode: 'web_gemini',
    openaiBaseUrl: 'http://127.0.0.1:8788/v1',
    openaiApiKey: '',
    openaiModel: 'deepseek-v4.1-flash',
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
    cliModel: '',
  };
  try {
    const raw = localStorage.getItem(GENERATOR_PREFS_KEY);
    return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<SavedGenPrefs>) } : fallback;
  } catch {
    return fallback;
  }
}

interface InlineAiPopoverProps {
  open: boolean;
  selectedText: string;
  anchorTop: number;
  anchorLeft: number;
  onReplaceSelection: (markdown: string) => void;
  onInsertBelow: (markdown: string) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export function InlineAiPopover({
  open,
  selectedText,
  anchorTop,
  anchorLeft,
  onReplaceSelection,
  onInsertBelow,
  onClose,
  onNotify,
}: InlineAiPopoverProps) {
  const [customPrompt, setCustomPrompt] = useState('');
  const [running, setRunning] = useState(false);
  const [waitingWebReqId, setWaitingWebReqId] = useState<string | null>(null);
  const [resultText, setResultText] = useState('');
  const [errorText, setErrorText] = useState('');

  useEffect(() => {
    if (!open) {
      setRunning(false);
      setWaitingWebReqId(null);
      setResultText('');
      setErrorText('');
      setCustomPrompt('');
    }
  }, [open]);

  useEffect(() => {
    if (!open || !isTauriRuntime) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;

    listen<InlineAiBridgeResult>('showworker://inline-ai-received', (event) => {
      if (!event.payload?.markdown) return;
      if (waitingWebReqId && event.payload.requestId && event.payload.requestId !== waitingWebReqId) {
        return;
      }
      setWaitingWebReqId(null);
      setRunning(false);
      setResultText(event.payload.markdown.trim());
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, waitingWebReqId]);

  if (!open || !selectedText.trim()) return null;

  const runInstruction = async (instruction: string) => {
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction) return;

    setRunning(true);
    setErrorText('');
    setResultText('');

    const fullPrompt = `${cleanInstruction}\n\n<selected_content>\n${selectedText.trim()}\n</selected_content>`;
    const prefs = loadGenPrefs();

    try {
      if (prefs.mode === 'web_gemini' || prefs.mode === 'web_chatgpt') {
        const target = prefs.mode === 'web_chatgpt' ? 'chatgpt' : 'gemini';
        const reqId = `inline-${Date.now()}`;
        setWaitingWebReqId(reqId);
        await queueWebPrompt({
          target,
          dateLabel: formatLocalDate(new Date()),
          prompt: fullPrompt,
          autoSubmit: true,
          autoReturn: true,
          openBrowser: true,
          taskKind: 'inline_ai',
          requestId: reqId,
        });
        onNotify(
          `已发送至网页端 ${target === 'chatgpt' ? 'ChatGPT' : 'Gemini'} 处理选区文本，完成后将自动回填预览`,
        );
        return;
      }

      const provider = prefs.mode;
      const model =
        provider === 'openai_api'
          ? prefs.openaiModel
          : provider === 'gemini_api'
            ? prefs.geminiModel
            : prefs.cliModel;
      const apiKey =
        provider === 'openai_api'
          ? prefs.openaiApiKey
          : provider === 'gemini_api'
            ? prefs.geminiApiKey
            : undefined;
      const apiBaseUrl = provider === 'openai_api' ? prefs.openaiBaseUrl : undefined;

      const res = await generateDailyReportDirect({
        provider,
        prompt: fullPrompt,
        model,
        apiBaseUrl,
        apiKey,
      });
      setResultText(res.markdown.trim());
      setRunning(false);
    } catch (err) {
      setRunning(false);
      setWaitingWebReqId(null);
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const safeTop = Math.max(52, Math.min(window.innerHeight - 340, anchorTop));
  const safeLeft = Math.max(16, Math.min(window.innerWidth - 400, anchorLeft));

  return (
    <div
      className="fixed z-50 w-[380px] rounded-2xl border shadow-2xl p-3 text-xs space-y-2.5 no-print"
      style={{
        top: safeTop,
        left: safeLeft,
        backgroundColor: 'var(--bg-elevated)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-primary)',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold">
          <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
          <span>AI 局部润色与排版增强</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-0.5 rounded hover:opacity-75 cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 5 个高频快捷动作 */}
      <div className="flex flex-wrap gap-1.5">
        {PRESET_ACTIONS.map((act) => (
          <button
            key={act.id}
            type="button"
            disabled={running}
            onClick={() => void runInstruction(act.instruction)}
            className="px-2 py-1 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-45 font-medium text-[11px]"
            style={{
              borderColor: 'var(--border-subtle)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            {act.label}
          </button>
        ))}
      </div>

      {/* 自定义自由指令 */}
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={customPrompt}
          disabled={running}
          onChange={(e) => setCustomPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && customPrompt.trim()) {
              e.preventDefault();
              void runInstruction(
                `${customPrompt.trim()}（只输出最终处理后的 Markdown 内容，不要开场白或解释）`,
              );
            }
          }}
          placeholder="或输入自定义要求按 Enter（如：缩写到 80 字内）..."
          className="flex-1 px-2.5 py-1.5 rounded-lg border text-[11px] focus:outline-none"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-subtle)',
          }}
        />
        <button
          type="button"
          disabled={running || !customPrompt.trim()}
          onClick={() =>
            void runInstruction(
              `${customPrompt.trim()}（只输出最终处理后的 Markdown 内容，不要开场白或解释）`,
            )
          }
          className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40"
          style={{
            backgroundColor: 'var(--accent-primary)',
            color: 'var(--accent-fg)',
          }}
          title="执行自定义 AI 指令"
        >
          <CornerDownLeft className="w-3.5 h-3.5" />
        </button>
      </div>

      {running && (
        <div
          className="rounded-xl border px-3 py-2.5 flex items-center gap-2 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-code)' }}
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <span>
            {waitingWebReqId
              ? '正在由网页端 AI 生成并自动回传...'
              : '正在处理选区文本...'}
          </span>
        </div>
      )}

      {errorText && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-2 text-[11px] text-red-500">
          处理失败：{errorText}
        </div>
      )}

      {resultText && (
        <div className="space-y-2 pt-0.5">
          <textarea
            value={resultText}
            onChange={(e) => setResultText(e.target.value)}
            rows={5}
            className="w-full p-2 rounded-xl border font-editor-mono text-[11px] leading-relaxed resize-y focus:outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
            }}
          />

          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(resultText);
                onNotify('已复制 AI 处理结果');
              }}
              className="flex items-center gap-1 px-2 py-1 rounded-lg border cursor-pointer hover:opacity-85 text-[11px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <ClipboardCopy className="w-3 h-3" />
              <span>复制</span>
            </button>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onInsertBelow(resultText);
                  onClose();
                }}
                className="px-2.5 py-1 rounded-lg border cursor-pointer hover:opacity-85 font-medium text-[11px]"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
              >
                插入到下方
              </button>
              <button
                type="button"
                onClick={() => {
                  onReplaceSelection(resultText);
                  onClose();
                }}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg cursor-pointer hover:opacity-90 font-semibold text-[11px]"
                style={{
                  backgroundColor: 'var(--accent-primary)',
                  color: 'var(--accent-fg)',
                }}
              >
                <Check className="w-3 h-3" />
                <span>替换选区</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Check, ClipboardCopy, Loader2, Send, X } from 'lucide-react';
import type { ImChannelType } from '@/core/models';
import { extractReportTitle, markdownToImPlainText } from '@/core/markdown/imFormatter';
import { publishReportToIm } from '@/services/daily/dailyService';

const IM_CONFIG_STORAGE_KEY = 'showworker:im-publish-configs:v1';

type PrimaryTab = 'wecom' | 'feishu' | 'dingtalk' | 'custom';

interface PerChannelSaved {
  webhookUrl: string;
  secret: string;
  wecomMode: 'markdown' | 'text';
  customHeadersJson: string;
  customBodyTemplate: string;
}

interface AllChannelConfigs {
  activeTab: PrimaryTab;
  channels: Record<PrimaryTab, PerChannelSaved>;
}

const DEFAULT_CUSTOM_BODY = `{
  "title": "{{title}}",
  "reportDate": "{{date}}",
  "markdown": "{{markdown}}",
  "content": "{{plainText}}"
}`;

function createEmptyChannel(): PerChannelSaved {
  return {
    webhookUrl: '',
    secret: '',
    wecomMode: 'markdown',
    customHeadersJson: '',
    customBodyTemplate: DEFAULT_CUSTOM_BODY,
  };
}

function loadSavedImConfigs(): AllChannelConfigs {
  const fallback: AllChannelConfigs = {
    activeTab: 'wecom',
    channels: {
      wecom: createEmptyChannel(),
      feishu: createEmptyChannel(),
      dingtalk: createEmptyChannel(),
      custom: createEmptyChannel(),
    },
  };
  try {
    const raw = localStorage.getItem(IM_CONFIG_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AllChannelConfigs>;
    return {
      activeTab: parsed.activeTab || 'wecom',
      channels: {
        wecom: { ...createEmptyChannel(), ...(parsed.channels?.wecom || {}) },
        feishu: { ...createEmptyChannel(), ...(parsed.channels?.feishu || {}) },
        dingtalk: { ...createEmptyChannel(), ...(parsed.channels?.dingtalk || {}) },
        custom: { ...createEmptyChannel(), ...(parsed.channels?.custom || {}) },
      },
    };
  } catch {
    return fallback;
  }
}

interface ImPublishModalProps {
  open: boolean;
  markdown: string;
  fileName?: string;
  dateLabel?: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export function ImPublishModal({
  open,
  markdown,
  fileName,
  dateLabel,
  onClose,
  onNotify,
}: ImPublishModalProps) {
  const [configs, setConfigs] = useState<AllChannelConfigs>(loadSavedImConfigs);
  const [titleInput, setTitleInput] = useState('');
  const [previewMode, setPreviewMode] = useState<'im_plain' | 'markdown'>('im_plain');
  const [sending, setSending] = useState(false);
  const [copiedPlain, setCopiedPlain] = useState(false);
  const [statusFeedback, setStatusFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const plainText = useMemo(() => markdownToImPlainText(markdown), [markdown]);
  const inferredDate = useMemo(() => {
    if (dateLabel) return dateLabel;
    const m = /(\d{4}-\d{2}-\d{2}(?:[_~]\d{4}-\d{2}-\d{2})?)/.exec(
      `${fileName || ''} ${markdown.slice(0, 120)}`,
    );
    return m ? m[1] : new Date().toISOString().slice(0, 10);
  }, [dateLabel, fileName, markdown]);

  useEffect(() => {
    if (!open) return;
    setTitleInput(extractReportTitle(markdown, fileName));
    setStatusFeedback(null);
  }, [open, markdown, fileName]);

  if (!open) return null;

  const activeTab = configs.activeTab;
  const current = configs.channels[activeTab];

  const updateConfigs = (next: AllChannelConfigs) => {
    setConfigs(next);
    localStorage.setItem(IM_CONFIG_STORAGE_KEY, JSON.stringify(next));
  };

  const setActiveTab = (tab: PrimaryTab) => {
    setStatusFeedback(null);
    updateConfigs({ ...configs, activeTab: tab });
  };

  const patchCurrentChannel = (patch: Partial<PerChannelSaved>) => {
    updateConfigs({
      ...configs,
      channels: {
        ...configs.channels,
        [activeTab]: { ...current, ...patch },
      },
    });
  };

  const handleCopyPlain = async () => {
    try {
      await navigator.clipboard.writeText(plainText);
      setCopiedPlain(true);
      onNotify(`已复制 IM 汇报纯文本（${plainText.length} 字），可直接粘贴到微信/企微/飞书/钉钉`);
      setTimeout(() => setCopiedPlain(false), 1800);
    } catch {
      onNotify('复制剪贴板失败');
    }
  };

  const handlePublish = async () => {
    if (!current.webhookUrl.trim()) {
      setStatusFeedback({ ok: false, text: '请先填写对应机器人 Webhook 或日报系统接口地址' });
      return;
    }
    const resolvedChannel: ImChannelType =
      activeTab === 'wecom'
        ? current.wecomMode === 'text'
          ? 'wecom_text'
          : 'wecom'
        : activeTab;

    setSending(true);
    setStatusFeedback(null);
    try {
      const res = await publishReportToIm({
        channel: resolvedChannel,
        webhookUrl: current.webhookUrl.trim(),
        secret: current.secret.trim() || undefined,
        title: titleInput.trim() || '工作日报',
        dateLabel: inferredDate,
        markdown,
        plainText,
        customHeadersJson:
          activeTab === 'custom' ? current.customHeadersJson.trim() || undefined : undefined,
        customBodyTemplate:
          activeTab === 'custom' ? current.customBodyTemplate.trim() || undefined : undefined,
      });
      const channelName =
        activeTab === 'wecom'
          ? '企业微信'
          : activeTab === 'feishu'
            ? '飞书卡片'
            : activeTab === 'dingtalk'
              ? '钉钉'
              : '日报系统接口';
      setStatusFeedback({
        ok: true,
        text: `✅ 已成功投递至${channelName}（HTTP ${res.statusCode}）`,
      });
      onNotify(`日报已一键投递至${channelName}`);
    } catch (err) {
      setStatusFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSending(false);
    }
  };

  const placeholderByTab: Record<PrimaryTab, string> = {
    wecom: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
    feishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    dingtalk: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    custom: 'http://192.168.x.x:8080/api/daily-report/submit',
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 no-print"
      onClick={() => {
        if (!sending) onClose();
      }}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border shadow-2xl overflow-hidden text-xs flex flex-col max-h-[90vh]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="px-4 py-3 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <div className="flex items-center gap-2 font-semibold text-sm">
            <Send className="w-4 h-4" style={{ color: 'var(--accent-primary)' }} />
            <span>一键投递日报 / 周报到办公 IM 或日报系统</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:opacity-75 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto thin-scroll">
          {/* 渠道选择卡片 */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(
              [
                ['wecom', '企业微信机器人'],
                ['feishu', '飞书机器人卡片'],
                ['dingtalk', '钉钉群机器人'],
                ['custom', '自定义日报接口'],
              ] as [PrimaryTab, string][]
            ).map(([tab, label]) => {
              const active = activeTab === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setActiveTab(tab)}
                  className="px-3 py-2 rounded-xl border font-medium cursor-pointer text-center"
                  style={
                    active
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent-primary)',
                          color: 'var(--accent-primary)',
                        }
                      : { borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }
                  }
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* 标题与 Webhook 配置 */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="space-y-1">
              <label className="block font-medium" style={{ color: 'var(--text-muted)' }}>
                汇报标题
              </label>
              <input
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>

            <div className="sm:col-span-2 space-y-1">
              <label className="block font-medium" style={{ color: 'var(--text-muted)' }}>
                {activeTab === 'custom' ? '日报系统 POST 接口地址（内网自动直连）' : '群机器人 Webhook 地址（自动保存在本机）'}
              </label>
              <input
                type="url"
                value={current.webhookUrl}
                onChange={(e) => patchCurrentChannel({ webhookUrl: e.target.value })}
                placeholder={placeholderByTab[activeTab]}
                className="w-full px-2.5 py-1.5 rounded-lg border font-editor-mono"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>
          </div>

          {activeTab === 'wecom' && (
            <div className="flex items-center gap-4">
              <span style={{ color: 'var(--text-muted)' }}>消息格式：</span>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  checked={current.wecomMode === 'markdown'}
                  onChange={() => patchCurrentChannel({ wecomMode: 'markdown' })}
                  className="accent-blue-600"
                />
                <span>企业微信 Markdown（推荐）</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  checked={current.wecomMode === 'text'}
                  onChange={() => patchCurrentChannel({ wecomMode: 'text' })}
                  className="accent-blue-600"
                />
                <span>干净汇报纯文本（支持全客户端）</span>
              </label>
            </div>
          )}

          {(activeTab === 'feishu' || activeTab === 'dingtalk') && (
            <div className="space-y-1">
              <label className="block font-medium" style={{ color: 'var(--text-muted)' }}>
                {activeTab === 'feishu'
                  ? '飞书签名校验密钥（可选，开启了签名校验时填写）'
                  : '钉钉加签密钥 SEC...（可选，开启了加签安全设置时填写）'}
              </label>
              <input
                type="password"
                value={current.secret}
                onChange={(e) => patchCurrentChannel({ secret: e.target.value })}
                placeholder="未开启加签可留空"
                className="w-full px-2.5 py-1.5 rounded-lg border font-editor-mono"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                }}
              />
            </div>
          )}

          {activeTab === 'custom' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="block font-medium" style={{ color: 'var(--text-muted)' }}>
                  自定义请求头 JSON（可选，如 Authorization）
                </label>
                <textarea
                  rows={4}
                  value={current.customHeadersJson}
                  onChange={(e) => patchCurrentChannel({ customHeadersJson: e.target.value })}
                  placeholder='{"Authorization": "Bearer xxx"}'
                  className="w-full px-2.5 py-1.5 rounded-lg border font-editor-mono"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium" style={{ color: 'var(--text-muted)' }}>
                  JSON 请求体模板（支持 &#123;&#123;title&#125;&#125; / &#123;&#123;date&#125;&#125; / &#123;&#123;markdown&#125;&#125; / &#123;&#123;plainText&#125;&#125;）
                </label>
                <textarea
                  rows={4}
                  value={current.customBodyTemplate}
                  onChange={(e) => patchCurrentChannel({ customBodyTemplate: e.target.value })}
                  className="w-full px-2.5 py-1.5 rounded-lg border font-editor-mono"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                  }}
                />
              </div>
            </div>
          )}

          {/* 投递内容预览与一键纯文本复制 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setPreviewMode('im_plain')}
                  className="px-2 py-0.5 rounded border cursor-pointer"
                  style={
                    previewMode === 'im_plain'
                      ? {
                          backgroundColor: 'var(--accent-primary)',
                          borderColor: 'var(--accent-primary)',
                          color: 'var(--accent-fg)',
                        }
                      : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                  }
                >
                  IM 纯文本汇报预览（去 # 与 **）
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode('markdown')}
                  className="px-2 py-0.5 rounded border cursor-pointer"
                  style={
                    previewMode === 'markdown'
                      ? {
                          backgroundColor: 'var(--accent-primary)',
                          borderColor: 'var(--accent-primary)',
                          color: 'var(--accent-fg)',
                        }
                      : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                  }
                >
                  Markdown 原文
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleCopyPlain()}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md border cursor-pointer hover:opacity-85"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                {copiedPlain ? (
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                ) : (
                  <ClipboardCopy className="w-3.5 h-3.5" />
                )}
                <span>{copiedPlain ? '已复制汇报文本' : '一键复制汇报纯文本'}</span>
              </button>
            </div>

            <pre
              className="max-h-48 overflow-y-auto thin-scroll rounded-xl border p-3 whitespace-pre-wrap leading-relaxed font-sans"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-code)',
              }}
            >
              {previewMode === 'im_plain' ? plainText : markdown}
            </pre>
          </div>

          {statusFeedback && (
            <div
              className={`rounded-xl border px-3 py-2 leading-relaxed ${
                statusFeedback.ok
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-600'
                  : 'border-red-500/35 bg-red-500/10 text-red-500'
              }`}
            >
              {statusFeedback.text}
            </div>
          )}
        </div>

        <div
          className="px-4 py-3 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <button
            type="button"
            onClick={onClose}
            disabled={sending}
            className="px-3 py-1.5 rounded-lg border cursor-pointer hover:opacity-80 disabled:opacity-50"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            关闭
          </button>
          <button
            type="button"
            onClick={() => void handlePublish()}
            disabled={sending}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-medium cursor-pointer hover:opacity-90 disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent-primary)',
              color: 'var(--accent-fg)',
            }}
          >
            {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            <span>{sending ? '正在投递...' : '立即一键投递'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

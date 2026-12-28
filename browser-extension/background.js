const DEFAULT_PORT = 27182;
const ALARM_NAME = 'showworker-bridge-keepalive';
const EXT_VERSION = chrome.runtime.getManifest?.()?.version || '1.3.3';

const activePorts = {
  gemini: new Set(),
  chatgpt: new Set(),
};

let bgPollTimer = null;
let bgPollingInFlight = false;
let currentPollIntervalMs = 1500;
let lastDispatchedPromptId = '';
let creatingOffscreen = null;

const unacceptedPromptByTarget = {
  gemini: null,
  chatgpt: null,
};

async function ensureOffscreenKeepalive() {
  if (!chrome.offscreen) return;
  try {
    if (chrome.runtime.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
      });
      if (contexts && contexts.length > 0) return;
    }
    if (creatingOffscreen) {
      await creatingOffscreen;
      return;
    }
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Keep localhost ShowWorker daily report bridge connected without opening duplicate tabs',
    });
    await creatingOffscreen;
  } catch {
    // 已存在或当前浏览器不支持时忽略
  } finally {
    creatingOffscreen = null;
  }
}

function ensureAlarm() {
  if (!chrome.alarms) return;
  try {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  } catch {
    // ignore
  }
}

async function getBridgeConfig() {
  const data = await chrome.storage.local.get({
    bridgePort: DEFAULT_PORT,
    bridgeToken: '',
  });
  return {
    port: Number(data.bridgePort) || DEFAULT_PORT,
    token: String(data.bridgeToken || '').trim(),
  };
}

async function bridgeRequest(path, method = 'GET', body = null) {
  const { port, token } = await getBridgeConfig();
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers['X-ShowWorker-Token'] = token;
  }

  const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await resp.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { ok: false, error: text || `HTTP ${resp.status}` };
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      error: json.error || `本地桥接返回错误 (${resp.status})`,
    };
  }
  return { ok: true, status: resp.status, data: json };
}

async function queryTargetTabs(target) {
  try {
    const patterns =
      target === 'chatgpt'
        ? ['https://chatgpt.com/*', 'https://chat.openai.com/*']
        : ['https://gemini.google.com/*'];
    return (await chrome.tabs.query({ url: patterns })) || [];
  } catch {
    return [];
  }
}

function pickBestTab(tabs) {
  if (!tabs || tabs.length === 0) return null;
  const activeTab = tabs.find((t) => t.active && !t.discarded);
  if (activeTab) return activeTab;
  const nonDiscarded = tabs.filter((t) => !t.discarded);
  if (nonDiscarded.length > 0) {
    return nonDiscarded[nonDiscarded.length - 1];
  }
  return tabs[tabs.length - 1];
}

function sendTabMessageAsync(tabId, payload) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, payload, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: true });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: String(err) });
    }
  });
}

async function dispatchPromptToSingleTab(target, pending, existingTabs) {
  const scriptFile = target === 'chatgpt' ? 'content-chatgpt.js' : 'content-gemini.js';
  const targetUrl =
    target === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app';

  unacceptedPromptByTarget[target] = { pending, dispatchedAt: Date.now() };

  const chosenTab = pickBestTab(existingTabs);
  if (chosenTab && chosenTab.id != null) {
    const tabId = chosenTab.id;
    try {
      // 在浏览器窗口内切到该标签页以解除后台渲染冻结（不抢占操作系统焦点）
      await chrome.tabs.update(tabId, { active: true });
    } catch {
      // ignore
    }

    // 若标签页曾被 Chrome 内存节省程序休眠丢弃，直接在原标签页重载，重连后自动执行缓存任务
    if (chosenTab.discarded) {
      try {
        await chrome.tabs.reload(tabId);
        return;
      } catch {
        // ignore
      }
    }

    // 1. 优先直接发消息给该标签页已有的内容脚本
    const pingRes = await sendTabMessageAsync(tabId, {
      type: 'RUN_PENDING_PROMPT',
      pending,
    });
    if (pingRes?.ok) {
      return;
    }

    // 2. 若该标签页是在扩展安装/刷新前就打开的旧页面，热注入最新脚本后直接在同一标签页发送（零刷新、零新开页）
    if (chrome.scripting) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: [scriptFile],
        });
        await new Promise((r) => setTimeout(r, 350));
        const retryRes = await sendTabMessageAsync(tabId, {
          type: 'RUN_PENDING_PROMPT',
          pending,
        });
        if (retryRes?.ok) {
          return;
        }
      } catch {
        // 若热注入受限则原地刷新该标签页接管
      }
    }

    try {
      await chrome.tabs.reload(tabId);
      return;
    } catch {
      // fallback below
    }
  }

  // 仅当整个浏览器里没有任何已打开的对应标签页时，才新建唯一一个标签页
  try {
    await chrome.tabs.create({ url: targetUrl, active: true });
  } catch {
    // ignore
  }
}

function adjustPollInterval(ms) {
  if (bgPollTimer && currentPollIntervalMs === ms) return;
  if (bgPollTimer) {
    clearInterval(bgPollTimer);
    bgPollTimer = null;
  }
  currentPollIntervalMs = ms;
  bgPollTimer = setInterval(() => {
    void pollBridgeAlways();
  }, ms);
}

async function pollBridgeAlways() {
  if (bgPollingInFlight) return;
  bgPollingInFlight = true;
  try {
    const [geminiTabs, chatgptTabs] = await Promise.all([
      queryTargetTabs('gemini'),
      queryTargetTabs('chatgpt'),
    ]);
    const gCount = Math.max(geminiTabs.length, activePorts.gemini.size);
    const cCount = Math.max(chatgptTabs.length, activePorts.chatgpt.size);

    const res = await bridgeRequest(
      `/api/bridge/pending-prompt?extReady=1&extVer=${encodeURIComponent(EXT_VERSION)}&geminiTabs=${gCount}&chatgptTabs=${cCount}`,
      'GET',
    );
    if (!res?.ok) {
      adjustPollInterval(3000);
      return;
    }

    // ShowWorker 在线时保持 1.2s 高响应轮询
    adjustPollInterval(1200);

    const pending = res.data?.pendingPrompt;
    if (!pending || !pending.prompt || pending.promptId === lastDispatchedPromptId) {
      return;
    }

    const target = pending.target === 'chatgpt' ? 'chatgpt' : 'gemini';
    lastDispatchedPromptId = pending.promptId;
    await bridgeRequest('/api/bridge/prompt-consumed', 'POST', {
      promptId: pending.promptId,
    });

    const targetTabs = target === 'chatgpt' ? chatgptTabs : geminiTabs;
    await dispatchPromptToSingleTab(target, pending, targetTabs);
  } catch {
    // ShowWorker 未启动时降频到 3.5s 静默待命
    adjustPollInterval(3500);
  } finally {
    bgPollingInFlight = false;
  }
}

function bootstrapBackground() {
  void ensureOffscreenKeepalive();
  ensureAlarm();
  adjustPollInterval(1200);
  void pollBridgeAlways();
}

bootstrapBackground();

chrome.runtime.onStartup?.addListener(bootstrapBackground);
chrome.runtime.onInstalled?.addListener(bootstrapBackground);
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    void ensureOffscreenKeepalive();
    void pollBridgeAlways();
  }
});

chrome.runtime.onConnect.addListener((port) => {
  const target =
    port.name === 'sw-tab-chatgpt'
      ? 'chatgpt'
      : port.name === 'sw-tab-gemini'
        ? 'gemini'
        : null;
  if (!target) return;

  activePorts[target].add(port);
  void pollBridgeAlways();

  // 若刚打开/刚重载的标签页有待执行任务，重连后立即下发
  const cached = unacceptedPromptByTarget[target];
  if (cached && Date.now() - cached.dispatchedAt <= 45000) {
    try {
      port.postMessage({ type: 'RUN_PENDING_PROMPT', pending: cached.pending });
    } catch {
      // ignore
    }
  }

  port.onMessage.addListener((msg) => {
    if (msg?.type === 'SW_KEEPALIVE') {
      void pollBridgeAlways();
    } else if (msg?.type === 'SW_PROMPT_ACCEPTED') {
      if (
        unacceptedPromptByTarget[target]?.pending?.promptId === msg.promptId ||
        !msg.promptId
      ) {
        unacceptedPromptByTarget[target] = null;
      }
    } else if (msg?.type === 'SW_PROGRESS') {
      void bridgeRequest('/api/bridge/progress', 'POST', {
        target: msg.target || target,
        promptId: msg.promptId || undefined,
        stage: msg.stage || 'idle',
        message: msg.message || '',
        outputChars: typeof msg.outputChars === 'number' ? msg.outputChars : undefined,
        matchedTier: msg.matchedTier || undefined,
        extensionVersion: msg.extensionVersion || EXT_VERSION,
        diagnosticSummary: msg.diagnosticSummary || undefined,
      }).catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    activePorts[target].delete(port);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'SW_OFFSCREEN_HEARTBEAT': {
          void pollBridgeAlways();
          sendResponse({ ok: true });
          return;
        }
        case 'SW_PROMPT_ACCEPTED': {
          const t = message.target === 'chatgpt' ? 'chatgpt' : 'gemini';
          if (
            unacceptedPromptByTarget[t]?.pending?.promptId === message.promptId ||
            !message.promptId
          ) {
            unacceptedPromptByTarget[t] = null;
          }
          sendResponse({ ok: true });
          return;
        }
        case 'BRIDGE_HEALTH': {
          const res = await bridgeRequest('/api/bridge/health', 'GET');
          sendResponse(res);
          return;
        }
        case 'BRIDGE_GET_PENDING_PROMPT': {
          const src = message.source
            ? `?source=${encodeURIComponent(message.source)}&extReady=1&extVer=${encodeURIComponent(EXT_VERSION)}`
            : `?extReady=1&extVer=${encodeURIComponent(EXT_VERSION)}`;
          const res = await bridgeRequest(`/api/bridge/pending-prompt${src}`, 'GET');
          sendResponse(res);
          return;
        }
        case 'BRIDGE_REPORT_PROGRESS': {
          const res = await bridgeRequest('/api/bridge/progress', 'POST', {
            target: message.target || 'gemini',
            promptId: message.promptId || undefined,
            stage: message.stage || 'idle',
            message: message.message || '',
            outputChars: typeof message.outputChars === 'number' ? message.outputChars : undefined,
            matchedTier: message.matchedTier || undefined,
            extensionVersion: message.extensionVersion || EXT_VERSION,
            diagnosticSummary: message.diagnosticSummary || undefined,
          });
          sendResponse(res);
          return;
        }
        case 'BRIDGE_CONSUME_PROMPT': {
          const res = await bridgeRequest('/api/bridge/prompt-consumed', 'POST', {
            promptId: message.promptId,
          });
          sendResponse(res);
          return;
        }
        case 'BRIDGE_PUSH_GPT': {
          const res = await bridgeRequest('/api/bridge/gpt-conversations', 'POST', {
            conversations: message.conversations || [],
          });
          sendResponse(res);
          return;
        }
        case 'BRIDGE_PUSH_REPORT': {
          const res = await bridgeRequest('/api/bridge/daily-report', 'POST', {
            markdown: message.markdown || '',
            dateLabel: message.dateLabel || '',
            sourceUrl: message.sourceUrl || '',
            autoSave: Boolean(message.autoSave),
            taskKind: message.taskKind || undefined,
            requestId: message.requestId || undefined,
          });
          sendResponse(res);
          return;
        }
        default:
          sendResponse({ ok: false, error: '未知消息类型' });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: `无法连接本地 ShowWorker（请确认已启动应用）：${err?.message || String(err)}`,
      });
    }
  })();

  return true;
});

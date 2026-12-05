const DEFAULT_PORT = 27182;

const activePorts = {
  gemini: new Set(),
  chatgpt: new Set(),
};

let bgPollTimer = null;
let bgPollingInFlight = false;
let lastDispatchedPromptId = '';
const unacceptedPromptByTarget = {
  gemini: null,
  chatgpt: null,
};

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

function pickPreferredPort(target) {
  const ports = Array.from(activePorts[target] || []);
  if (ports.length === 0) return null;
  const activeTabPort = ports.find((p) => p.sender?.tab?.active);
  return activeTabPort || ports[ports.length - 1];
}

async function pollBridgeForOpenTabs() {
  if (bgPollingInFlight) return;
  const geminiCount = activePorts.gemini.size;
  const chatgptCount = activePorts.chatgpt.size;
  if (geminiCount === 0 && chatgptCount === 0) {
    stopBgPoller();
    return;
  }

  bgPollingInFlight = true;
  try {
    const res = await bridgeRequest(
      `/api/bridge/pending-prompt?geminiTabs=${geminiCount}&chatgptTabs=${chatgptCount}`,
      'GET',
    );
    if (!res?.ok) return;
    const pending = res.data?.pendingPrompt;
    if (!pending || !pending.prompt || pending.promptId === lastDispatchedPromptId) {
      return;
    }

    const target = pending.target === 'chatgpt' ? 'chatgpt' : 'gemini';
    const port = pickPreferredPort(target);
    if (!port) return;

    lastDispatchedPromptId = pending.promptId;
    unacceptedPromptByTarget[target] = { pending, dispatchedAt: Date.now() };
    await bridgeRequest('/api/bridge/prompt-consumed', 'POST', {
      promptId: pending.promptId,
    });

    try {
      port.postMessage({ type: 'RUN_PENDING_PROMPT', pending });
    } catch {
      activePorts[target].delete(port);
    }
  } catch {
    // ShowWorker 未启动或网络暂不可用时静默跳过
  } finally {
    bgPollingInFlight = false;
  }
}

function ensureBgPoller() {
  if (bgPollTimer) return;
  void pollBridgeForOpenTabs();
  bgPollTimer = setInterval(() => {
    void pollBridgeForOpenTabs();
  }, 1500);
}

function stopBgPoller() {
  if (bgPollTimer) {
    clearInterval(bgPollTimer);
    bgPollTimer = null;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const target =
    port.name === 'sw-tab-chatgpt'
      ? 'chatgpt'
      : port.name === 'sw-tab-gemini'
        ? 'gemini'
        : null;
  if (!target) return;

  activePorts[target].add(port);
  ensureBgPoller();

  // 若此前刚打开的页面在弱网跳转/刷新前尚未完成填框，重连后自动补发一次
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
      ensureBgPoller();
    } else if (msg?.type === 'SW_PROMPT_ACCEPTED') {
      if (
        unacceptedPromptByTarget[target]?.pending?.promptId === msg.promptId ||
        !msg.promptId
      ) {
        unacceptedPromptByTarget[target] = null;
      }
    }
  });

  port.onDisconnect.addListener(() => {
    activePorts[target].delete(port);
    if (activePorts.gemini.size === 0 && activePorts.chatgpt.size === 0) {
      stopBgPoller();
    }
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'BRIDGE_HEALTH': {
          const res = await bridgeRequest('/api/bridge/health', 'GET');
          sendResponse(res);
          return;
        }
        case 'BRIDGE_GET_PENDING_PROMPT': {
          const src = message.source ? `?source=${encodeURIComponent(message.source)}` : '';
          const res = await bridgeRequest(`/api/bridge/pending-prompt${src}`, 'GET');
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

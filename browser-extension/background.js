const DEFAULT_PORT = 27182;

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
          const res = await bridgeRequest('/api/bridge/pending-prompt', 'GET');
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

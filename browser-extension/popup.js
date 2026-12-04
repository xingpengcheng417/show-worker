const portInput = document.getElementById('portInput');
const tokenInput = document.getElementById('tokenInput');
const saveBtn = document.getElementById('saveBtn');
const openGeminiBtn = document.getElementById('openGeminiBtn');
const openGptBtn = document.getElementById('openGptBtn');
const statusBadge = document.getElementById('statusBadge');
const statusText = document.getElementById('statusText');
const msgBox = document.getElementById('msgBox');

function setStatus(state, text) {
  statusBadge.className = `status ${state}`;
  statusText.textContent = text;
}

async function testConnection() {
  setStatus('', '检测中...');
  const health = await chrome.runtime.sendMessage({ type: 'BRIDGE_HEALTH' });
  if (!health?.ok) {
    setStatus('err', '未连接');
    msgBox.textContent = health?.error || '请先打开本地 ShowWorker 桌面应用。';
    return;
  }

  const pending = await chrome.runtime.sendMessage({ type: 'BRIDGE_GET_PENDING_PROMPT' });
  if (!pending?.ok) {
    setStatus('err', 'Token 无效');
    msgBox.textContent = pending?.error || '已连上端口，但配对 Token 不匹配，请在 ShowWorker 中重新复制。';
    return;
  }

  setStatus('ok', `已连接 :${health.data.port}`);
  msgBox.textContent = health.data.hasPendingPrompt
    ? '配对成功，检测到有一条待投递给 Gemini 的日报素材！'
    : '配对成功，可在 Gemini 与 ChatGPT 页面使用右下角悬浮胶囊。';
}

async function init() {
  const cfg = await chrome.storage.local.get({ bridgePort: 27182, bridgeToken: '' });
  portInput.value = String(cfg.bridgePort || 27182);
  tokenInput.value = String(cfg.bridgeToken || '');
  await testConnection();
}

saveBtn.addEventListener('click', async () => {
  const port = Number(portInput.value) || 27182;
  const token = tokenInput.value.trim();
  await chrome.storage.local.set({ bridgePort: port, bridgeToken: token });
  await testConnection();
});

openGeminiBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://gemini.google.com/app' });
});

openGptBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://chatgpt.com/' });
});

void init();

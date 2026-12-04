(() => {
  if (window.__showWorkerGptInjected) return;
  window.__showWorkerGptInjected = true;

  let collapsed = false;

  const host = document.createElement('div');
  host.id = 'showworker-gpt-bridge-root';
  host.style.position = 'fixed';
  host.style.right = '20px';
  host.style.bottom = '20px';
  host.style.zIndex = '2147483640';
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .card {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        background: rgba(255, 255, 255, 0.96);
        color: #1f2329;
        border: 1px solid #dbe2ea;
        border-radius: 14px;
        box-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
        padding: 10px 12px;
        width: 270px;
        backdrop-filter: blur(8px);
      }
      .top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        font-size: 12px;
      }
      .badge {
        width: 18px;
        height: 18px;
        border-radius: 5px;
        background: #10a37f;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .toggle {
        border: none;
        background: transparent;
        color: #64748b;
        cursor: pointer;
        font-size: 11px;
        padding: 2px 6px;
        border-radius: 6px;
      }
      .toggle:hover {
        background: #f1f5f9;
      }
      .body {
        margin-top: 8px;
      }
      .body.hidden {
        display: none;
      }
      .status {
        font-size: 11px;
        color: #475569;
        line-height: 1.45;
        margin-bottom: 8px;
        word-break: break-word;
      }
      .actions {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      button.action {
        width: 100%;
        border: 1px solid #d1d5db;
        background: #ffffff;
        color: #1f2329;
        border-radius: 8px;
        padding: 7px 10px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
      }
      button.action.primary {
        background: #10a37f;
        border-color: #10a37f;
        color: #ffffff;
      }
      button.action:hover {
        opacity: 0.92;
      }
    </style>
    <div class="card">
      <div class="top">
        <div class="title">
          <span class="badge">G</span>
          <span>ShowWorker · GPT 同步</span>
        </div>
        <button id="swToggle" class="toggle" type="button">收起</button>
      </div>
      <div id="swBody" class="body">
        <div id="swStatus" class="status">桌面端与网页端同账号云端同步，点击可将近两天对话推送到 ShowWorker。</div>
        <div class="actions">
          <button id="swSyncRecentBtn" class="action primary" type="button">同步近 2 天全部对话</button>
          <button id="swSyncCurrentBtn" class="action" type="button">仅同步当前打开的对话</button>
        </div>
      </div>
    </div>
  `;

  const statusEl = shadow.getElementById('swStatus');
  const bodyEl = shadow.getElementById('swBody');
  const toggleBtn = shadow.getElementById('swToggle');
  const syncRecentBtn = shadow.getElementById('swSyncRecentBtn');
  const syncCurrentBtn = shadow.getElementById('swSyncCurrentBtn');

  function setStatus(text) {
    statusEl.textContent = text;
  }

  toggleBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    bodyEl.classList.toggle('hidden', collapsed);
    toggleBtn.textContent = collapsed ? '展开' : '收起';
  });

  function extractCurrentDomConversation() {
    const nodes = Array.from(document.querySelectorAll('[data-message-author-role]'));
    const turns = [];
    const nowIso = new Date().toISOString();
    for (const el of nodes) {
      const role = el.getAttribute('data-message-author-role');
      if (role !== 'user' && role !== 'assistant') continue;
      const text = (el.innerText || el.textContent || '').trim();
      if (!text) continue;
      turns.push({ role, text, timestamp: nowIso });
    }
    if (turns.length === 0) return null;

    const pathMatch = window.location.pathname.match(/\/c\/([^/?#]+)/);
    const id = pathMatch ? pathMatch[1] : `dom-${Date.now()}`;
    const title = (document.title || 'ChatGPT 对话').replace(/\s*[-|]\s*ChatGPT\s*$/i, '').trim() || 'ChatGPT 对话';
    return {
      id,
      title,
      updatedAt: nowIso,
      turns,
    };
  }

  function extractTurnsFromMapping(mapping, fallbackIso) {
    if (!mapping || typeof mapping !== 'object') return [];
    const list = [];
    for (const node of Object.values(mapping)) {
      const msg = node?.message;
      if (!msg) continue;
      const role = msg?.author?.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const parts = Array.isArray(msg?.content?.parts) ? msg.content.parts : [];
      const text = parts
        .filter((p) => typeof p === 'string')
        .map((p) => p.trim())
        .filter(Boolean)
        .join('\n');
      if (!text) continue;
      const ct = Number(msg.create_time || 0);
      const iso = ct > 0 ? new Date(ct * 1000).toISOString() : fallbackIso;
      list.push({ ct, role, text, timestamp: iso });
    }
    list.sort((a, b) => a.ct - b.ct);
    return list.map(({ role, text, timestamp }) => ({ role, text, timestamp }));
  }

  async function syncRecentViaSessionApi() {
    setStatus('正在读取当前已登录账号的近 2 天对话...');
    const sessionResp = await fetch('/api/auth/session', { credentials: 'include' });
    if (!sessionResp.ok) {
      throw new Error('未检测到已登录的 ChatGPT 会话，请先完成登录');
    }
    const sessionData = await sessionResp.json();
    const accessToken = sessionData?.accessToken;
    if (!accessToken) {
      throw new Error('无法获取当前页面会话令牌，请尝试点击「仅同步当前打开的对话」');
    }

    const headers = { Authorization: `Bearer ${accessToken}` };
    const listResp = await fetch('/backend-api/conversations?offset=0&limit=30&order=updated', {
      credentials: 'include',
      headers,
    });
    if (!listResp.ok) {
      throw new Error(`拉取对话列表失败 (HTTP ${listResp.status})`);
    }
    const listJson = await listResp.json();
    const items = Array.isArray(listJson?.items) ? listJson.items : [];

    const cutoffMs = Date.now() - 48 * 3600 * 1000;
    const recentItems = items.filter((it) => {
      const ts = it.update_time ? Date.parse(it.update_time) : 0;
      return !Number.isNaN(ts) && ts >= cutoffMs;
    });

    if (recentItems.length === 0) {
      setStatus('最近 48 小时内没有新的 ChatGPT 对话记录。');
      return;
    }

    const conversations = [];
    for (let i = 0; i < recentItems.length; i += 1) {
      const meta = recentItems[i];
      setStatus(`正在同步 (${i + 1}/${recentItems.length})：${meta.title || meta.id}`);
      try {
        const detailResp = await fetch(`/backend-api/conversation/${meta.id}`, {
          credentials: 'include',
          headers,
        });
        if (!detailResp.ok) continue;
        const detail = await detailResp.json();
        const fallbackIso = meta.update_time || new Date().toISOString();
        const turns = extractTurnsFromMapping(detail?.mapping, fallbackIso);
        if (turns.length === 0) continue;
        conversations.push({
          id: meta.id,
          title: meta.title || detail?.title || 'ChatGPT 对话',
          updatedAt: fallbackIso,
          turns,
        });
      } catch {
        // 跳过单条拉取异常
      }
    }

    if (conversations.length === 0) {
      setStatus('未能解析到有效对话文本，可尝试打开具体对话后点「仅同步当前打开的对话」。');
      return;
    }

    const pushRes = await chrome.runtime.sendMessage({
      type: 'BRIDGE_PUSH_GPT',
      conversations,
    });
    if (pushRes?.ok) {
      setStatus(`✅ 已同步 ${conversations.length} 条 ChatGPT 对话到 ShowWorker！`);
    } else {
      setStatus(`同步失败：${pushRes?.error || '请检查 ShowWorker 连接与配对 Token'}`);
    }
  }

  syncRecentBtn.addEventListener('click', async () => {
    try {
      await syncRecentViaSessionApi();
    } catch (err) {
      const domConv = extractCurrentDomConversation();
      if (domConv) {
        const pushRes = await chrome.runtime.sendMessage({
          type: 'BRIDGE_PUSH_GPT',
          conversations: [domConv],
        });
        if (pushRes?.ok) {
          setStatus(`批量接口受限，已自动降级同步当前对话「${domConv.title}」到 ShowWorker！`);
          return;
        }
      }
      setStatus(`同步失败：${err?.message || String(err)}`);
    }
  });

  syncCurrentBtn.addEventListener('click', async () => {
    const conv = extractCurrentDomConversation();
    if (!conv) {
      setStatus('当前页面未检测到对话消息，请先打开一条 ChatGPT 对话。');
      return;
    }
    setStatus(`正在同步当前对话「${conv.title}」...`);
    const res = await chrome.runtime.sendMessage({
      type: 'BRIDGE_PUSH_GPT',
      conversations: [conv],
    });
    if (res?.ok) {
      setStatus(`✅ 已同步当前对话（${conv.turns.length} 条消息）到 ShowWorker！`);
    } else {
      setStatus(`同步失败：${res?.error || '请检查 ShowWorker 连接与配对 Token'}`);
    }
  });
})();

(() => {
  if (window.__showWorkerGeminiInjected) return;
  window.__showWorkerGeminiInjected = true;

  let lastConsumedPromptId = '';
  let lastKnownDateLabel = '';
  let activeAutoReturnTimer = null;
  let collapsed = false;

  document.getElementById('showworker-gemini-bridge-root')?.remove();
  const host = document.createElement('div');
  host.id = 'showworker-gemini-bridge-root';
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
        width: 272px;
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
        background: #2563eb;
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
        transition: opacity 0.15s ease;
      }
      button.action.primary {
        background: #2563eb;
        border-color: #2563eb;
        color: #ffffff;
      }
      button.action:hover {
        opacity: 0.9;
      }
    </style>
    <div class="card">
      <div class="top">
        <div class="title">
          <span class="badge">S</span>
          <span>ShowWorker 日报助手</span>
        </div>
        <button id="swToggle" class="toggle" type="button">收起</button>
      </div>
      <div id="swBody" class="body">
        <div id="swStatus" class="status">已就绪，自动监听 ShowWorker 日报投递...</div>
        <div class="actions">
          <button id="swFillBtn" class="action" type="button">拉取并填入日报素材</button>
          <button id="swSendBackBtn" class="action primary" type="button">回传最新日报到 ShowWorker</button>
        </div>
      </div>
    </div>
  `;

  const statusEl = shadow.getElementById('swStatus');
  const bodyEl = shadow.getElementById('swBody');
  const toggleBtn = shadow.getElementById('swToggle');
  const fillBtn = shadow.getElementById('swFillBtn');
  const sendBackBtn = shadow.getElementById('swSendBackBtn');

  function setStatus(text) {
    statusEl.textContent = text;
  }

  toggleBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    bodyEl.classList.toggle('hidden', collapsed);
    toggleBtn.textContent = collapsed ? '展开' : '收起';
  });

  const PAGE_SCRIPT_INIT_TS = Date.now();
  let isExecutingPrompt = false;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function findGeminiEditor() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea[aria-label]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        return el;
      }
    }
    return null;
  }

  function findGeminiSendButton() {
    const selectors = [
      'button.send-button',
      'button[data-test-id*="send"]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Submit"]',
      'button[mattooltip*="发送"]',
      'button[mattooltip*="提交"]',
      'button[mattooltip*="Send"]',
      'button[mattooltip*="Submit"]',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        return btn;
      }
    }

    // 兼容新版 Gemini 界面（圆形蓝底 ↑ 提交按钮）
    const iconBtns = Array.from(document.querySelectorAll('button')).filter((btn) => {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      if (btn.offsetParent === null) return false;
      const icon = btn.querySelector('mat-icon, [fonticon], [data-mat-icon-name]');
      const iconName = (
        icon?.getAttribute('fonticon') ||
        icon?.getAttribute('data-mat-icon-name') ||
        icon?.textContent ||
        ''
      )
        .trim()
        .toLowerCase();
      return iconName === 'send' || iconName === 'arrow_upward' || iconName === 'north';
    });
    if (iconBtns.length > 0) {
      return iconBtns[iconBtns.length - 1];
    }

    // 兜底：在输入框所属容器内找最右侧可用且非语音/加号的按钮
    const editor = findGeminiEditor();
    const container =
      editor?.closest('input-container, .input-area-container, .text-input-field, form, fieldset') ||
      editor?.parentElement?.parentElement?.parentElement;
    if (container) {
      const candidates = Array.from(container.querySelectorAll('button')).filter((btn) => {
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        if (btn.offsetParent === null) return false;
        const meta = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('mattooltip') || ''} ${btn.textContent || ''}`;
        if (/麦克风|语音|mic|voice|添加|上传|add|upload|plus|展开|expand|工具|tools|停止|stop/i.test(meta)) {
          return false;
        }
        return true;
      });
      if (candidates.length > 0) {
        return candidates[candidates.length - 1];
      }
    }
    return null;
  }

  function editorStillHasText() {
    const editor = findGeminiEditor();
    if (!editor) return false;
    const text = editor.tagName === 'TEXTAREA' ? editor.value : editor.textContent || '';
    return text.trim().length > 20;
  }

  function triggerEnterOnEditor() {
    const editor = findGeminiEditor();
    if (!editor) return;
    editor.focus();
    const evInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    editor.dispatchEvent(new KeyboardEvent('keydown', evInit));
    editor.dispatchEvent(new KeyboardEvent('keypress', evInit));
    editor.dispatchEvent(new KeyboardEvent('keyup', evInit));
  }

  function getGeminiUserQueryNodes() {
    const selectors = [
      'user-query',
      'user-query-content',
      '[data-test-id="user-query"]',
      '.user-query-container',
      '.query-text',
    ];
    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter(
        (el) => (el.textContent || '').trim().length > 0,
      );
      if (nodes.length > 0) {
        return nodes;
      }
    }
    return [];
  }

  function isGeminiPageBootstrapping() {
    if (document.readyState !== 'complete') return true;
    const loadingSelectors = [
      'mat-progress-bar[mode="indeterminate"]',
      '.loading-spinner',
      '[aria-busy="true"]',
    ];
    for (const sel of loadingSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        return true;
      }
    }
    return false;
  }

  async function waitForGeminiReady(timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    let stableHits = 0;

    setStatus('⏳ 等待网页端 Gemini 完全加载就绪...');
    while (Date.now() < deadline) {
      const editor = findGeminiEditor();
      if (editor && document.readyState === 'complete' && !isGeminiPageBootstrapping()) {
        stableHits += 1;
        if (stableHits >= 3) {
          // 刚打开的新页面额外缓冲 1.2s，等 Angular 事件与后端初始化完成
          const pageAge = Date.now() - PAGE_SCRIPT_INIT_TS;
          if (pageAge < 6000) {
            await sleep(Math.min(1400, 6000 - pageAge));
          }
          return true;
        }
      } else {
        stableHits = 0;
      }
      await sleep(350);
    }
    return Boolean(findGeminiEditor());
  }

  async function waitForGeminiSendButtonReady(timeoutMs = 7000) {
    const deadline = Date.now() + timeoutMs;
    let nudged = false;
    while (Date.now() < deadline) {
      const btn = findGeminiSendButton();
      if (btn) return btn;
      if (!nudged && Date.now() > deadline - timeoutMs + 1500) {
        nudged = true;
        const editor = findGeminiEditor();
        if (editor) {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
          editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      await sleep(350);
    }
    return findGeminiSendButton();
  }

  function hasGeminiSubmissionStarted(baseline) {
    if (isGeminiGenerating()) return true;
    const userNodes = getGeminiUserQueryNodes();
    const curLastUser = userNodes.length > 0 ? userNodes[userNodes.length - 1] : null;
    if (userNodes.length > baseline.userCount || (curLastUser && curLastUser !== baseline.lastUserNode)) {
      return true;
    }
    const nodes = getGeminiResponseNodes();
    const curLastResp = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    if (nodes.length > baseline.responseCount || (curLastResp && curLastResp !== baseline.lastResponseNode)) {
      return true;
    }
    const latest = extractLatestGeminiMarkdown();
    if (latest && latest !== baseline.responseText) return true;
    if (
      !/^\/app\/[^/]+/.test(baseline.pathname) &&
      /^\/app\/[^/]+/.test(window.location.pathname)
    ) {
      return true;
    }
    return false;
  }

  async function ensureFreshGeminiChatIfNeeded() {
    // 若当前在历史会话页（/app/<id>），在同一标签页内点击「发起新对话」以复用此标签页而不新开窗口
    if (!/^\/app\/[^/]+/.test(window.location.pathname)) {
      return;
    }
    const newChatSelectors = [
      '[data-test-id="new-chat-button"] button',
      '[data-test-id="new-chat-button"] a',
      '[data-test-id="new-chat-button"]',
      'a[href="/app"]',
      'button[aria-label*="发起新对话"]',
      'button[aria-label*="新对话"]',
      'button[aria-label*="New chat"]',
    ];
    let btn = null;
    for (const sel of newChatSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        btn = el;
        break;
      }
    }
    if (!btn) return;
    btn.click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (!/^\/app\/[^/]+/.test(window.location.pathname) && findGeminiEditor() && !editorStillHasText()) {
        await sleep(500);
        break;
      }
    }
  }

  function fillPromptIntoEditor(promptText) {
    const editor = findGeminiEditor();
    if (!editor) {
      return false;
    }
    editor.focus();

    if (editor.tagName === 'TEXTAREA') {
      editor.value = promptText;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }

    // 针对 Quill / contenteditable 构造干净的段落节点并派发 input 事件
    editor.innerHTML = '';
    const lines = promptText.split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      if (line.length === 0) {
        p.appendChild(document.createElement('br'));
      } else {
        p.textContent = line;
      }
      editor.appendChild(p);
    }
    editor.classList.remove('ql-blank');
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function htmlNodeToMarkdown(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }
    const tag = node.tagName.toLowerCase();
    if (['button', 'svg', 'style', 'script'].includes(tag)) {
      return '';
    }
    const childrenMd = () =>
      Array.from(node.childNodes)
        .map((c) => htmlNodeToMarkdown(c))
        .join('');

    switch (tag) {
      case 'h1':
        return `\n# ${childrenMd().trim()}\n\n`;
      case 'h2':
        return `\n## ${childrenMd().trim()}\n\n`;
      case 'h3':
        return `\n### ${childrenMd().trim()}\n\n`;
      case 'h4':
        return `\n#### ${childrenMd().trim()}\n\n`;
      case 'p':
        return `${childrenMd().trim()}\n\n`;
      case 'br':
        return '\n';
      case 'strong':
      case 'b': {
        const inner = childrenMd().trim();
        return inner ? `**${inner}**` : '';
      }
      case 'em':
      case 'i': {
        const inner = childrenMd().trim();
        return inner ? `*${inner}*` : '';
      }
      case 'code': {
        if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
          return node.textContent || '';
        }
        return `\`${(node.textContent || '').trim()}\``;
      }
      case 'pre': {
        const codeEl = node.querySelector('code');
        const langMatch = (codeEl?.className || '').match(/language-([a-zA-Z0-9_-]+)/);
        const lang = langMatch ? langMatch[1] : '';
        const text = (codeEl ? codeEl.textContent : node.textContent) || '';
        return `\n\`\`\`${lang}\n${text.trimEnd()}\n\`\`\`\n\n`;
      }
      case 'ul': {
        const items = Array.from(node.children)
          .filter((c) => c.tagName.toLowerCase() === 'li')
          .map((li) => `- ${htmlNodeToMarkdown(li).trim().replace(/\n+/g, '\n  ')}`);
        return `\n${items.join('\n')}\n\n`;
      }
      case 'ol': {
        const items = Array.from(node.children)
          .filter((c) => c.tagName.toLowerCase() === 'li')
          .map((li, idx) => `${idx + 1}. ${htmlNodeToMarkdown(li).trim().replace(/\n+/g, '\n   ')}`);
        return `\n${items.join('\n')}\n\n`;
      }
      case 'li':
        return childrenMd();
      case 'blockquote':
        return `\n> ${childrenMd().trim().replace(/\n/g, '\n> ')}\n\n`;
      case 'hr':
        return '\n---\n\n';
      default:
        return childrenMd();
    }
  }

  function getGeminiResponseNodes() {
    const selectors = [
      'model-response message-content .markdown',
      'model-response .markdown',
      'message-content .markdown',
      '.response-content .markdown',
      'model-response message-content',
    ];
    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter(
        (el) => (el.textContent || '').trim().length > 10,
      );
      if (nodes.length > 0) {
        return nodes;
      }
    }
    return [];
  }

  function extractLatestGeminiMarkdown() {
    const nodes = getGeminiResponseNodes();
    if (nodes.length === 0) return '';
    const latest = nodes[nodes.length - 1];
    const md = htmlNodeToMarkdown(latest)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (md.length > 10) {
      return md;
    }
    return (latest.innerText || '').trim();
  }

  function isGeminiGenerating() {
    const stopSelectors = [
      'button[aria-label*="停止"]',
      'button[aria-label*="Stop"]',
      'button.stop-button',
      'mat-icon[fonticon="stop"]',
      '.stop-icon',
    ];
    for (const sel of stopSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        return true;
      }
    }
    return false;
  }

  function stopAutoReturnWatcher() {
    if (activeAutoReturnTimer) {
      clearInterval(activeAutoReturnTimer);
      activeAutoReturnTimer = null;
    }
  }

  function isModelRefusalText(text) {
    const t = (text || '').trim();
    if (!t || t.length > 140) return false;
    return (
      /我只是一个语言模型|无法提供这方面的帮助|无法协助|不能提供.*帮助|抱歉.*无法完成/i.test(t) ||
      /I'?m just a language model|I cannot help with that|I can'?t assist with that/i.test(t)
    );
  }

  function startAutoReturnWatcher(dateLabel, baseline, taskMeta = {}) {
    stopAutoReturnWatcher();
    const startedAt = Date.now();
    let lastObservedText = '';
    let stableTicks = 0;
    const isInline = taskMeta.taskKind === 'inline_ai';
    const minLen = isInline ? 2 : 25;

    setStatus('⏳ 已自动发送，正在等待 Gemini 生成完毕后自动回传 ShowWorker...');

    activeAutoReturnTimer = setInterval(async () => {
      if (Date.now() - startedAt > 150000) {
        stopAutoReturnWatcher();
        setStatus('等待超时，若已生成完成请手动点击下方「回传最新日报到 ShowWorker」。');
        return;
      }

      const nodes = getGeminiResponseNodes();
      const curLastResp = nodes.length > 0 ? nodes[nodes.length - 1] : null;
      const latest = extractLatestGeminiMarkdown();
      const changed =
        (curLastResp && curLastResp !== baseline.lastResponseNode) ||
        nodes.length > baseline.responseCount ||
        (latest && latest !== baseline.responseText);
      if (!changed) {
        return;
      }

      if (!isGeminiGenerating() && isModelRefusalText(latest)) {
        stopAutoReturnWatcher();
        setStatus(
          '⚠️ Gemini 触发了安全拒答：请回 ShowWorker 取消勾选涉及代理/脚本/敏感词的个人会话后重试，或改选「网页端 ChatGPT 一键托管」。',
        );
        return;
      }

      if (latest.length < minLen) {
        return;
      }

      if (isGeminiGenerating()) {
        lastObservedText = latest;
        stableTicks = 0;
        setStatus(`✍️ Gemini 正在生成（已输出 ${latest.length} 字）...`);
        return;
      }

      if (latest === lastObservedText) {
        stableTicks += 1;
      } else {
        lastObservedText = latest;
        stableTicks = 0;
      }

      if (stableTicks >= 3) {
        stopAutoReturnWatcher();
        setStatus('🚀 生成完毕，正在自动回传到 ShowWorker...');
        const pushRes = await chrome.runtime.sendMessage({
          type: 'BRIDGE_PUSH_REPORT',
          markdown: latest,
          dateLabel: dateLabel || lastKnownDateLabel,
          sourceUrl: window.location.href,
          autoSave: !isInline,
          taskKind: taskMeta.taskKind || '',
          requestId: taskMeta.requestId || '',
        });
        if (pushRes?.ok) {
          setStatus(`✅ 日报（约 ${latest.length} 字）已自动回传并保存至 ShowWorker！`);
        } else {
          setStatus(`自动回传失败：${pushRes?.error || '请检查 ShowWorker 连接'}`);
        }
      }
    }, 900);
  }

  async function submitGeminiWithNetworkRetry(promptText, baseline) {
    const maxRounds = 4;
    for (let round = 1; round <= maxRounds; round += 1) {
      if (hasGeminiSubmissionStarted(baseline)) {
        return true;
      }

      // 若页面水合过程中把输入框冲清空了，自动重新填入
      if (!editorStillHasText()) {
        setStatus(
          round === 1
            ? '✍️ 正在填入日报素材...'
            : `⏳ 页面刚加载完毕，第 ${round}/${maxRounds} 次重新填入并提交...`,
        );
        const filled = fillPromptIntoEditor(promptText);
        if (!filled) {
          await sleep(1200);
          continue;
        }
        await sleep(450);
      }

      const sendBtn = await waitForGeminiSendButtonReady(round === 1 ? 7000 : 5000);
      if (sendBtn) {
        sendBtn.click();
      } else {
        triggerEnterOnEditor();
      }

      // 观察最多 4.8 秒，等待真实发送信号（停止按钮 / 用户气泡 / 新回复 / 会话 URL 变更）
      const confirmDeadline = Date.now() + 4800;
      let triedEnterFallback = false;
      while (Date.now() < confirmDeadline) {
        await sleep(350);
        if (hasGeminiSubmissionStarted(baseline)) {
          return true;
        }
        // 点击按钮 1.2 秒后文本仍原封不动留在输入框里，补一次 Enter
        if (!triedEnterFallback && Date.now() > confirmDeadline - 3600 && editorStillHasText()) {
          triedEnterFallback = true;
          triggerEnterOnEditor();
        }
      }

      if (round < maxRounds) {
        setStatus(`⏳ 网络较慢未确认发出，正在进行第 ${round + 1}/${maxRounds} 次自动重试...`);
        await sleep(1200);
      }
    }
    return hasGeminiSubmissionStarted(baseline);
  }

  async function executePendingPrompt(pending, alreadyConsumed = false) {
    if (!pending || !pending.prompt) return;
    if (pending.promptId && pending.promptId === lastConsumedPromptId) return;
    if (isExecutingPrompt) return;
    isExecutingPrompt = true;

    try {
      const pageReady = await waitForGeminiReady(25000);
      if (!pageReady) {
        setStatus('⏳ 页面加载超时，未找到 Gemini 输入框，请等网页加载完成后点「拉取并填入日报素材」。');
        return;
      }

      // 直接在当前已打开的同一个标签页与对话中继续发送（不再新开页或强制跳回新会话）
      const initUserNodes = getGeminiUserQueryNodes();
      const initRespNodes = getGeminiResponseNodes();
      const baseline = {
        userCount: initUserNodes.length,
        lastUserNode: initUserNodes.length > 0 ? initUserNodes[initUserNodes.length - 1] : null,
        responseCount: initRespNodes.length,
        lastResponseNode: initRespNodes.length > 0 ? initRespNodes[initRespNodes.length - 1] : null,
        responseText: extractLatestGeminiMarkdown(),
        pathname: window.location.pathname,
      };

      const ok = fillPromptIntoEditor(pending.prompt);
      if (!ok) {
        setStatus('检测到待投递素材，但未找到 Gemini 输入框，请进入聊天页面后点「拉取并填入日报素材」。');
        return;
      }

      lastConsumedPromptId = pending.promptId || `local-${Date.now()}`;
      lastKnownDateLabel = pending.dateLabel || '';
      if (bgPort) {
        try {
          bgPort.postMessage({ type: 'SW_PROMPT_ACCEPTED', promptId: pending.promptId });
        } catch {
          // ignore
        }
      }
      try {
        void chrome.runtime.sendMessage({
          type: 'SW_PROMPT_ACCEPTED',
          target: 'gemini',
          promptId: pending.promptId,
        });
      } catch {
        // ignore
      }
      if (!alreadyConsumed && pending.promptId) {
        await chrome.runtime.sendMessage({
          type: 'BRIDGE_CONSUME_PROMPT',
          promptId: pending.promptId,
        });
      }

      if (pending.autoSubmit) {
        await sleep(500);
        const submitted = await submitGeminiWithNetworkRetry(pending.prompt, baseline);
        const taskMeta = {
          taskKind: pending.taskKind || '',
          requestId: pending.requestId || '',
        };
        if (submitted) {
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          } else {
            setStatus(`已自动填入并发送 ${pending.dateLabel || ''} 素材，完成后点击下方按钮回传。`);
          }
        } else {
          // 极端弱网未能自动确认发出时，确保素材保留在输入框并继续监听，方便用户手动补点发送后仍自动回传
          if (!editorStillHasText()) {
            fillPromptIntoEditor(pending.prompt);
          }
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          }
          setStatus(
            `⚠️ 网络较慢导致自动提交未确认成功，日报素材已保留在输入框中；网络恢复后手动点发送即可自动回传！`,
          );
        }
      } else {
        setStatus(`已填入 ${pending.dateLabel || ''} 日报素材，请核对后发送，完成后点下方按钮回传。`);
      }
    } finally {
      isExecutingPrompt = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'SW_PING') {
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'RUN_PENDING_PROMPT' && msg.pending) {
      void executePendingPrompt(msg.pending, true);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  let bgPort = null;
  function connectBackgroundPort() {
    try {
      const port = chrome.runtime.connect({ name: 'sw-tab-gemini' });
      bgPort = port;
      port.onMessage.addListener((msg) => {
        if (msg?.type === 'RUN_PENDING_PROMPT' && msg.pending) {
          void executePendingPrompt(msg.pending, true);
        }
      });
      port.onDisconnect.addListener(() => {
        if (bgPort === port) bgPort = null;
        setTimeout(connectBackgroundPort, 2000);
      });
    } catch {
      bgPort = null;
    }
  }

  connectBackgroundPort();
  setInterval(() => {
    if (bgPort) {
      try {
        bgPort.postMessage({ type: 'SW_KEEPALIVE' });
      } catch {
        bgPort = null;
        connectBackgroundPort();
      }
    } else {
      connectBackgroundPort();
    }
  }, 20000);

  async function pollPendingPrompt(manual = false) {
    if (!manual && bgPort) return;
    const res = await chrome.runtime.sendMessage({
      type: 'BRIDGE_GET_PENDING_PROMPT',
      source: 'gemini',
    });
    if (!res?.ok) {
      if (manual) {
        setStatus(res?.error || '未能连接 ShowWorker，请检查扩展弹窗中的端口和 Token');
      }
      return;
    }

    const pending = res.data?.pendingPrompt;
    if (!pending || !pending.prompt) {
      if (manual) {
        setStatus('当前没有待填入的日报素材，请先在 ShowWorker 中点击「网页端 Gemini 一键生成」。');
      }
      return;
    }

    if (!manual && pending.target && pending.target !== 'gemini') {
      return;
    }

    await executePendingPrompt(pending, false);
  }

  fillBtn.addEventListener('click', () => {
    void pollPendingPrompt(true);
  });

  sendBackBtn.addEventListener('click', async () => {
    const md = extractLatestGeminiMarkdown();
    if (!md) {
      setStatus('未检测到 Gemini 回复内容，请等待日报生成完成后再点击回传。');
      return;
    }
    setStatus('正在回传日报到 ShowWorker...');
    const res = await chrome.runtime.sendMessage({
      type: 'BRIDGE_PUSH_REPORT',
      markdown: md,
      dateLabel: lastKnownDateLabel,
      sourceUrl: window.location.href,
    });
    if (res?.ok) {
      setStatus(`✅ 已回传到 ShowWorker（约 ${md.length} 字），切回应用即可保存打开！`);
    } else {
      setStatus(`回传失败：${res?.error || '请检查 ShowWorker 连接状态'}`);
    }
  });

  setTimeout(() => void pollPendingPrompt(false), 1200);
  setInterval(() => void pollPendingPrompt(false), 3000);
})();

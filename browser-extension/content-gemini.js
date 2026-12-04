(() => {
  if (window.__showWorkerGeminiInjected) return;
  window.__showWorkerGeminiInjected = true;

  let lastConsumedPromptId = '';
  let lastKnownDateLabel = '';
  let activeAutoReturnTimer = null;
  let collapsed = false;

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
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
      'button[mattooltip*="发送"]',
      'button[mattooltip*="Send"]',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        return btn;
      }
    }
    return null;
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

  function startAutoReturnWatcher(dateLabel, baselineCount, baselineText) {
    stopAutoReturnWatcher();
    const startedAt = Date.now();
    let lastObservedText = '';
    let stableTicks = 0;

    setStatus('⏳ 已自动发送，正在等待 Gemini 生成完毕后自动回传 ShowWorker...');

    activeAutoReturnTimer = setInterval(async () => {
      if (Date.now() - startedAt > 150000) {
        stopAutoReturnWatcher();
        setStatus('等待超时，若已生成完成请手动点击下方「回传最新日报到 ShowWorker」。');
        return;
      }

      const nodes = getGeminiResponseNodes();
      const latest = extractLatestGeminiMarkdown();
      const changed = nodes.length > baselineCount || (latest && latest !== baselineText);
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

      if (latest.length < 25) {
        return;
      }

      if (isGeminiGenerating()) {
        lastObservedText = latest;
        stableTicks = 0;
        setStatus(`✍️ Gemini 正在生成日报（已输出 ${latest.length} 字）...`);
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
        setStatus('🚀 生成完毕，正在自动回传日报到 ShowWorker...');
        const pushRes = await chrome.runtime.sendMessage({
          type: 'BRIDGE_PUSH_REPORT',
          markdown: latest,
          dateLabel: dateLabel || lastKnownDateLabel,
          sourceUrl: window.location.href,
          autoSave: true,
        });
        if (pushRes?.ok) {
          setStatus(`✅ 日报（约 ${latest.length} 字）已自动回传并保存至 ShowWorker！`);
        } else {
          setStatus(`自动回传失败：${pushRes?.error || '请检查 ShowWorker 连接'}`);
        }
      }
    }, 900);
  }

  function clickSendWithRetry(attempt, onSent) {
    const sendBtn = findGeminiSendButton();
    if (sendBtn) {
      sendBtn.click();
      onSent(true);
      return;
    }
    if (attempt < 5) {
      setTimeout(() => clickSendWithRetry(attempt + 1, onSent), 450);
    } else {
      onSent(false);
    }
  }

  async function pollPendingPrompt(manual = false) {
    if (!manual && document.hidden) return;
    const res = await chrome.runtime.sendMessage({ type: 'BRIDGE_GET_PENDING_PROMPT' });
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

    if (!manual && pending.promptId === lastConsumedPromptId) {
      return;
    }

    const baselineCount = getGeminiResponseNodes().length;
    const baselineText = extractLatestGeminiMarkdown();

    const ok = fillPromptIntoEditor(pending.prompt);
    if (!ok) {
      setStatus('检测到待投递素材，但未找到 Gemini 输入框，请进入聊天页面后点「拉取并填入日报素材」。');
      return;
    }

    lastConsumedPromptId = pending.promptId;
    lastKnownDateLabel = pending.dateLabel || '';
    await chrome.runtime.sendMessage({
      type: 'BRIDGE_CONSUME_PROMPT',
      promptId: pending.promptId,
    });

    if (pending.autoSubmit) {
      setTimeout(() => {
        clickSendWithRetry(0, (clicked) => {
          if (clicked) {
            if (pending.autoReturn) {
              startAutoReturnWatcher(pending.dateLabel || '', baselineCount, baselineText);
            } else {
              setStatus(`已自动填入并发送 ${pending.dateLabel || ''} 日报素材，完成后点击下方按钮回传。`);
            }
          } else {
            setStatus(`已填入 ${pending.dateLabel || ''} 日报素材，请手动点发送，完成后点下方按钮回传。`);
          }
        });
      }, 450);
    } else {
      setStatus(`已填入 ${pending.dateLabel || ''} 日报素材，请核对后发送，完成后点下方按钮回传。`);
    }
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

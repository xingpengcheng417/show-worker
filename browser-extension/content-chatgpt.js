(() => {
  if (window.__showWorkerGptInjected) return;
  window.__showWorkerGptInjected = true;

  let lastConsumedPromptId = '';
  let lastKnownDateLabel = '';
  let activeAutoReturnTimer = null;
  let collapsed = false;
  let lastProgressSig = '';
  let lastProgressAt = 0;
  const EXT_VERSION =
    (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || '1.3.3';

  document.getElementById('showworker-gpt-bridge-root')?.remove();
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
        width: 274px;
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
          <span>ShowWorker · ChatGPT 日报助手</span>
          <span style="font-size:10px;color:#64748b;font-weight:500;">v${EXT_VERSION}</span>
        </div>
        <button id="swToggle" class="toggle" type="button">收起</button>
      </div>
      <div id="swBody" class="body">
        <div id="swStatus" class="status">已就绪，自动监听 ShowWorker 发送给 ChatGPT 的日报素材...</div>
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

  function getChatGptEditorText(editor) {
    if (!editor) return '';
    const raw =
      editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT'
        ? editor.value || ''
        : editor.innerText || editor.textContent || '';
    return raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  }

  function isChatGptEditorFilled(editor, promptText) {
    if (!editor) return false;
    const actualNoWs = getChatGptEditorText(editor).replace(/\s+/g, '');
    const targetNoWs = String(promptText || '')
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/\s+/g, '');
    if (!targetNoWs) return true;
    if (!actualNoWs) return false;
    const minLen =
      targetNoWs.length <= 20
        ? Math.max(1, targetNoWs.length - 1)
        : Math.max(12, Math.floor(targetNoWs.length * 0.5));
    if (actualNoWs.length < minLen) return false;
    return actualNoWs.includes(targetNoWs.slice(0, Math.min(10, targetNoWs.length)));
  }

  function findChatGptEditor() {
    const selectors = [
      '#prompt-textarea[contenteditable="true"]',
      '#prompt-textarea[contenteditable="plaintext-only"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea#prompt-textarea',
      'div[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][contenteditable="plaintext-only"]',
    ];
    for (const sel of selectors) {
      const candidates = Array.from(document.querySelectorAll(sel));
      for (const el of candidates) {
        if (el.closest?.('#showworker-gpt-bridge-root')) continue;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (
          rect.width >= 80 &&
          rect.height >= 16 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden'
        ) {
          return el;
        }
      }
    }
    return null;
  }

  function findChatGptSendButton() {
    const selectors = [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send prompt"]',
      'button[aria-label*="Send message"]',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
    ];
    for (const sel of selectors) {
      const btns = Array.from(document.querySelectorAll(sel)).filter((btn) => {
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        if (btn.hasAttribute('aria-haspopup') || btn.hasAttribute('aria-expanded')) return false;
        if (btn.closest?.('#showworker-gpt-bridge-root, [role="menu"], [role="dialog"]')) return false;
        const label = `${btn.getAttribute('aria-label') || ''} ${btn.textContent || ''}`;
        if (/feedback|反馈|stop|停止|voice|语音|mic|麦克风|model|模型/i.test(label)) return false;
        const rect = btn.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (btns.length > 0) {
        return btns[btns.length - 1];
      }
    }
    return null;
  }

  function selectAllInChatGptEditor(editor, clearExisting = false) {
    editor.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (clearExisting && getChatGptEditorText(editor).length > 0) {
        document.execCommand('delete', false);
      }
    } catch {
      // ignore
    }
  }

  async function fillPromptIntoChatGptAsync(promptText) {
    let editor = findChatGptEditor();
    if (!editor) return { ok: false, method: 'no-editor' };
    editor.focus();

    if (editor.tagName === 'TEXTAREA') {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      if (nativeSetter) {
        nativeSetter.call(editor, promptText);
      } else {
        editor.value = promptText;
      }
      editor.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: promptText }),
      );
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(120);
      editor = findChatGptEditor() || editor;
      return { ok: isChatGptEditorFilled(editor, promptText), method: 'textarea' };
    }

    const verifyStable = async () => {
      await sleep(150);
      let cur = findChatGptEditor();
      if (!isChatGptEditorFilled(cur, promptText)) return false;
      await sleep(90);
      cur = findChatGptEditor();
      return isChatGptEditorFilled(cur, promptText);
    };

    try {
      selectAllInChatGptEditor(editor, getChatGptEditorText(editor).length > 0);
      if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
        const dt = new DataTransfer();
        dt.setData('text/plain', promptText);
        editor.dispatchEvent(
          new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }),
        );
        if (await verifyStable()) return { ok: true, method: 'paste' };
      }
    } catch {
      // fallback
    }

    try {
      editor = findChatGptEditor();
      if (editor) {
        selectAllInChatGptEditor(editor, getChatGptEditorText(editor).length > 0);
        document.execCommand('insertText', false, promptText);
        if (await verifyStable()) return { ok: true, method: 'execCommand' };
      }
    } catch {
      // fallback
    }

    try {
      editor = findChatGptEditor();
      if (editor) {
        editor.focus();
        const frag = document.createDocumentFragment();
        const lines = promptText.split('\n');
        for (const line of lines) {
          const p = document.createElement('p');
          if (line.length === 0) {
            p.appendChild(document.createElement('br'));
          } else {
            p.textContent = line;
          }
          frag.appendChild(p);
        }
        editor.replaceChildren(frag);
        editor.dispatchEvent(
          new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: promptText }),
        );
        editor.dispatchEvent(new Event('change', { bubbles: true }));
        if (await verifyStable()) return { ok: true, method: 'dom' };
      }
    } catch {
      // ignore
    }

    return { ok: false, method: 'failed' };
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

  function getChatGptAssistantNodes() {
    return Array.from(
      document.querySelectorAll('[data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"]'),
    ).filter((el) => (el.textContent || '').trim().length > 10);
  }

  function extractLatestChatGptMarkdown() {
    const assistantNodes = getChatGptAssistantNodes();
    if (assistantNodes.length === 0) {
      return '';
    }
    const latest = assistantNodes[assistantNodes.length - 1];
    const md = htmlNodeToMarkdown(latest)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return md.length > 10 ? md : (latest.innerText || '').trim();
  }

  function isChatGptGenerating() {
    const stopSelectors = [
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop"]',
      'button[aria-label*="停止"]',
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

  function collectSanitizedDomDiagnostic(extra = {}) {
    try {
      const editor = findChatGptEditor();
      const rawPath = window.location.pathname || '/';
      const pathnameShape = rawPath.replace(/^\/c\/[^/]+/, '/c/<id>');
      const assistantNodes = getChatGptAssistantNodes();
      const userNodes = getChatGptUserNodes();
      const payload = {
        extVersion: EXT_VERSION,
        host: window.location.host || 'chatgpt.com',
        pathnameShape,
        readyState: document.readyState,
        hasEditor: Boolean(editor),
        editorTag: editor ? editor.tagName.toLowerCase() : null,
        hasSendBtn: Boolean(findChatGptSendButton()),
        isGenerating: isChatGptGenerating(),
        assistantNodeCount: assistantNodes.length,
        userNodeCount: userNodes.length,
        stage: extra.stage || 'unknown',
        outputChars: typeof extra.outputChars === 'number' ? extra.outputChars : 0,
      };
      return JSON.stringify(payload);
    } catch (err) {
      return JSON.stringify({
        extVersion: EXT_VERSION,
        error: err?.message || 'diagnostic-failed',
      });
    }
  }

  function reportBridgeProgress(stage, message, extra = {}) {
    try {
      const now = Date.now();
      const sig = `${stage}:${extra.promptId || ''}`;
      if (sig === lastProgressSig && !extra.force && now - lastProgressAt < 1500) {
        return;
      }
      lastProgressSig = sig;
      lastProgressAt = now;
      const msg = {
        target: 'chatgpt',
        promptId: extra.promptId || undefined,
        stage,
        message: String(message || '').slice(0, 240),
        outputChars: typeof extra.outputChars === 'number' ? extra.outputChars : undefined,
        matchedTier: extra.matchedTier || undefined,
        extensionVersion: EXT_VERSION,
        diagnosticSummary: extra.diagnosticSummary || undefined,
      };
      if (bgPort) {
        try {
          bgPort.postMessage({ type: 'SW_PROGRESS', ...msg });
        } catch {
          // fallback below
        }
      }
      void chrome.runtime
        .sendMessage({ type: 'BRIDGE_REPORT_PROGRESS', ...msg })
        .catch(() => {});
    } catch {
      // ignore
    }
  }

  function startAutoReturnWatcher(dateLabel, baseline, taskMeta = {}) {
    stopAutoReturnWatcher();
    const startedAt = Date.now();
    let lastObservedText = '';
    let stableTicks = 0;
    let diag25sSent = false;
    const isInline = taskMeta.taskKind === 'inline_ai';
    const minLen = isInline ? 2 : 25;
    const promptId = taskMeta.promptId || '';

    setStatus('⏳ 已自动发送，正在等待 ChatGPT 生成完毕后自动回传 ShowWorker...');
    reportBridgeProgress('submitted', '已发送至 ChatGPT，等待开始回复...', {
      promptId,
      force: true,
    });

    activeAutoReturnTimer = setInterval(async () => {
      if (Date.now() - startedAt > 300000) {
        stopAutoReturnWatcher();
        setStatus('等待超时，若已生成完成请手动点击下方「回传最新日报到 ShowWorker」。');
        reportBridgeProgress('timeout', '等待 ChatGPT 回复超时（5 分钟）', {
          promptId,
          force: true,
          diagnosticSummary: collectSanitizedDomDiagnostic({ stage: 'timeout' }),
        });
        return;
      }

      const nodes = getChatGptAssistantNodes();
      const curLastResp = nodes.length > 0 ? nodes[nodes.length - 1] : null;
      const latest = extractLatestChatGptMarkdown();
      const changed =
        (curLastResp && curLastResp !== baseline.lastResponseNode) ||
        nodes.length > baseline.responseCount ||
        (latest && latest !== baseline.responseText);
      if (!changed) {
        if (!diag25sSent && Date.now() - startedAt >= 25000) {
          diag25sSent = true;
          reportBridgeProgress(
            isChatGptGenerating() ? 'thinking' : 'submitted',
            '已等待超过 25 秒尚未检测到新回复，已附带脱敏 DOM 诊断摘要',
            {
              promptId,
              force: true,
              diagnosticSummary: collectSanitizedDomDiagnostic({ stage: 'waiting_25s' }),
            },
          );
        } else if (isChatGptGenerating()) {
          reportBridgeProgress('thinking', 'ChatGPT 正在思考/准备回复...', { promptId });
        }
        return;
      }

      if (!isChatGptGenerating() && isModelRefusalText(latest)) {
        stopAutoReturnWatcher();
        const refusalMsg =
          '⚠️ ChatGPT 触发了安全拒答：请回 ShowWorker 取消勾选涉及代理/脚本/敏感词的个人会话后重试。';
        setStatus(refusalMsg);
        reportBridgeProgress('failed', 'ChatGPT 触发安全拒答', {
          promptId,
          force: true,
          outputChars: latest.length,
          diagnosticSummary: collectSanitizedDomDiagnostic({
            stage: 'refusal',
            outputChars: latest.length,
          }),
        });
        return;
      }

      if (latest.length < minLen) {
        return;
      }

      if (isChatGptGenerating()) {
        lastObservedText = latest;
        stableTicks = 0;
        setStatus(`✍️ ChatGPT 正在生成（已输出 ${latest.length} 字）...`);
        reportBridgeProgress('streaming', `ChatGPT 正在生成（已输出 ${latest.length} 字）...`, {
          promptId,
          outputChars: latest.length,
          matchedTier: 'chatgpt_role',
        });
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
        reportBridgeProgress('pushing', `生成完毕，正在自动回传（${latest.length} 字）...`, {
          promptId,
          outputChars: latest.length,
          matchedTier: 'chatgpt_role',
          force: true,
        });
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
          reportBridgeProgress('completed', `已回传 ${latest.length} 字`, {
            promptId,
            outputChars: latest.length,
            matchedTier: 'chatgpt_role',
            force: true,
          });
        } else {
          setStatus(`自动回传失败：${pushRes?.error || '请检查 ShowWorker 连接'}`);
          reportBridgeProgress('failed', `自动回传失败：${pushRes?.error || '连接异常'}`, {
            promptId,
            outputChars: latest.length,
            force: true,
            diagnosticSummary: collectSanitizedDomDiagnostic({
              stage: 'push_failed',
              outputChars: latest.length,
            }),
          });
        }
      }
    }, 900);
  }

  function editorStillHasText(expectedPrompt = '') {
    const editor = findChatGptEditor();
    if (!editor) return false;
    if (expectedPrompt) return isChatGptEditorFilled(editor, expectedPrompt);
    return getChatGptEditorText(editor).length > 0;
  }

  function triggerEnterOnChatGptEditor(expectedPrompt = '') {
    const editor = findChatGptEditor();
    if (!editor) return;
    if (
      expectedPrompt
        ? !isChatGptEditorFilled(editor, expectedPrompt)
        : getChatGptEditorText(editor).length === 0
    ) {
      return;
    }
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
    editor.dispatchEvent(new KeyboardEvent('keyup', evInit));
  }

  const PAGE_SCRIPT_INIT_TS = Date.now();
  let isExecutingPrompt = false;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getChatGptUserNodes() {
    return Array.from(document.querySelectorAll('[data-message-author-role="user"]')).filter(
      (el) => (el.textContent || '').trim().length > 0,
    );
  }

  async function waitForChatGptReady(timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    let stableHits = 0;

    setStatus('⏳ 等待网页端 ChatGPT 完全加载就绪...');
    while (Date.now() < deadline) {
      const editor = findChatGptEditor();
      if (editor && document.readyState === 'complete') {
        stableHits += 1;
        if (stableHits >= 3) {
          const pageAge = Date.now() - PAGE_SCRIPT_INIT_TS;
          if (pageAge < 5000) {
            await sleep(Math.min(1200, 5000 - pageAge));
          }
          return true;
        }
      } else {
        stableHits = 0;
      }
      await sleep(350);
    }
    return Boolean(findChatGptEditor());
  }

  async function waitForChatGptSendButtonReady(timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const btn = findChatGptSendButton();
      if (btn) return btn;
      await sleep(350);
    }
    return findChatGptSendButton();
  }

  function hasChatGptSubmissionStarted(baseline) {
    if (isChatGptGenerating()) return true;
    const userNodes = getChatGptUserNodes();
    const curLastUser = userNodes.length > 0 ? userNodes[userNodes.length - 1] : null;
    if (userNodes.length > baseline.userCount || (curLastUser && curLastUser !== baseline.lastUserNode)) {
      return true;
    }
    const nodes = getChatGptAssistantNodes();
    const curLastResp = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    if (nodes.length > baseline.responseCount || (curLastResp && curLastResp !== baseline.lastResponseNode)) {
      return true;
    }
    const latest = extractLatestChatGptMarkdown();
    if (latest && latest !== baseline.responseText) return true;
    if (
      !/^\/c\/[^/]+/.test(baseline.pathname) &&
      /^\/c\/[^/]+/.test(window.location.pathname)
    ) {
      return true;
    }
    return false;
  }

  async function ensureFreshChatGptIfNeeded() {
    if (!/^\/c\/[^/]+/.test(window.location.pathname)) {
      return;
    }
    const newChatSelectors = [
      'a[data-testid="create-new-chat-button"]',
      'button[data-testid="create-new-chat-button"]',
      'a[href="/"]',
      'button[aria-label*="New chat"]',
      'button[aria-label*="新聊天"]',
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
      if (!/^\/c\/[^/]+/.test(window.location.pathname) && findChatGptEditor() && !editorStillHasText()) {
        await sleep(500);
        break;
      }
    }
  }

  async function submitChatGptWithNetworkRetry(promptText, baseline) {
    const maxRounds = 4;
    let anyFillSucceeded = false;

    for (let round = 1; round <= maxRounds; round += 1) {
      if (hasChatGptSubmissionStarted(baseline)) {
        return { submitted: true, filled: true };
      }

      if (!editorStillHasText(promptText)) {
        setStatus(
          round === 1
            ? '✍️ 正在填入日报素材...'
            : `⏳ 输入框尚未保留内容，第 ${round}/${maxRounds} 次重新填入并提交...`,
        );
        const fillRes = await fillPromptIntoChatGptAsync(promptText);
        if (!fillRes.ok) {
          await sleep(1000);
          continue;
        }
        anyFillSucceeded = true;
        await sleep(350);
      } else {
        anyFillSucceeded = true;
      }

      if (!editorStillHasText(promptText)) {
        await sleep(600);
        continue;
      }

      const sendBtn = await waitForChatGptSendButtonReady(round === 1 ? 6000 : 4500);
      if (sendBtn && editorStillHasText(promptText)) {
        sendBtn.click();
      } else if (editorStillHasText(promptText)) {
        triggerEnterOnChatGptEditor(promptText);
      }

      const confirmDeadline = Date.now() + 4800;
      let triedEnterFallback = false;
      while (Date.now() < confirmDeadline) {
        await sleep(350);
        if (hasChatGptSubmissionStarted(baseline)) {
          return { submitted: true, filled: true };
        }
        if (
          !triedEnterFallback &&
          Date.now() > confirmDeadline - 3600 &&
          editorStillHasText(promptText)
        ) {
          triedEnterFallback = true;
          triggerEnterOnChatGptEditor(promptText);
        }
      }

      if (round < maxRounds) {
        setStatus(`⏳ 暂未确认发出，正在进行第 ${round + 1}/${maxRounds} 次自动重试...`);
        await sleep(1000);
      }
    }
    return {
      submitted: hasChatGptSubmissionStarted(baseline),
      filled: anyFillSucceeded || editorStillHasText(promptText),
    };
  }

  async function executePendingPrompt(pending, alreadyConsumed = false) {
    if (!pending || !pending.prompt) return;
    if (pending.promptId && pending.promptId === lastConsumedPromptId) return;
    if (isExecutingPrompt) return;
    isExecutingPrompt = true;

    try {
      const pageReady = await waitForChatGptReady(25000);
      if (!pageReady) {
        setStatus('⏳ 页面加载超时，未找到 ChatGPT 输入框，请等网页加载完成后点「拉取并填入日报素材」。');
        return;
      }

      // 直接在当前已打开的同一个标签页与对话中继续发送
      const initUserNodes = getChatGptUserNodes();
      const initRespNodes = getChatGptAssistantNodes();
      const baseline = {
        userCount: initUserNodes.length,
        lastUserNode: initUserNodes.length > 0 ? initUserNodes[initUserNodes.length - 1] : null,
        responseCount: initRespNodes.length,
        lastResponseNode: initRespNodes.length > 0 ? initRespNodes[initRespNodes.length - 1] : null,
        responseText: extractLatestChatGptMarkdown(),
        pathname: window.location.pathname,
      };

      const fillRes = await fillPromptIntoChatGptAsync(pending.prompt);
      if (!fillRes.ok && !findChatGptEditor()) {
        setStatus('检测到待投递素材，但未找到 ChatGPT 输入框，请进入聊天页后点「拉取并填入日报素材」。');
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
          target: 'chatgpt',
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

      const taskMeta = {
        taskKind: pending.taskKind || '',
        requestId: pending.requestId || '',
        promptId: pending.promptId || '',
      };

      reportBridgeProgress('filling', '正在填入 ChatGPT 输入框...', {
        promptId: taskMeta.promptId,
        force: true,
      });

      if (pending.autoSubmit) {
        await sleep(350);
        const result = await submitChatGptWithNetworkRetry(pending.prompt, baseline);
        if (result.submitted) {
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          } else {
            setStatus(`已自动填入并发送 ${pending.dateLabel || ''} 素材，完成后点击下方按钮回传。`);
            reportBridgeProgress('submitted', '已自动发送，请完成后手动回传', {
              promptId: taskMeta.promptId,
              force: true,
            });
          }
        } else if (!result.filled) {
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          }
          setStatus(
            '⚠️ 未能自动写入 ChatGPT 输入框，素材已复制在剪贴板中，请直接按 Ctrl+V 粘贴并发送（发送后将自动回传）！',
          );
          reportBridgeProgress('failed', '未能自动写入 ChatGPT 输入框，请手动粘贴发送', {
            promptId: taskMeta.promptId,
            force: true,
            diagnosticSummary: collectSanitizedDomDiagnostic({ stage: 'fill_failed' }),
          });
        } else {
          if (!editorStillHasText(pending.prompt)) {
            await fillPromptIntoChatGptAsync(pending.prompt);
          }
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          }
          setStatus(
            '⚠️ 自动点击发送未确认成功，日报素材已保留在输入框中；请手动点发送，完成后将自动回传！',
          );
          reportBridgeProgress('failed', '自动发送未确认成功，请手动点击发送', {
            promptId: taskMeta.promptId,
            force: true,
            diagnosticSummary: collectSanitizedDomDiagnostic({ stage: 'send_unconfirmed' }),
          });
        }
      } else if (fillRes.ok) {
        setStatus(`已填入 ${pending.dateLabel || ''} 日报素材，请核对后发送，完成后点下方按钮回传。`);
        reportBridgeProgress('submitted', '已填入素材，等待手动发送', {
          promptId: taskMeta.promptId,
          force: true,
        });
      } else {
        setStatus('⚠️ 未能自动写入 ChatGPT 输入框，素材已复制在剪贴板中，请直接按 Ctrl+V 粘贴。');
        reportBridgeProgress('failed', '未能自动写入 ChatGPT 输入框', {
          promptId: taskMeta.promptId,
          force: true,
          diagnosticSummary: collectSanitizedDomDiagnostic({ stage: 'fill_failed' }),
        });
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
      const port = chrome.runtime.connect({ name: 'sw-tab-chatgpt' });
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
      source: 'chatgpt',
    });
    if (!res?.ok) {
      if (manual) {
        setStatus(res?.error || '未能连接 ShowWorker，请检查扩展弹窗中的端口与配对 Token');
      }
      return;
    }

    const pending = res.data?.pendingPrompt;
    if (!pending || !pending.prompt) {
      if (manual) {
        setStatus('当前没有待填入的日报素材，请先在 ShowWorker 中点击「网页端 GPT 一键生成」。');
      }
      return;
    }

    if (!manual && pending.target && pending.target !== 'chatgpt') {
      return;
    }

    await executePendingPrompt(pending, false);
  }

  fillBtn.addEventListener('click', () => {
    void pollPendingPrompt(true);
  });

  sendBackBtn.addEventListener('click', async () => {
    const md = extractLatestChatGptMarkdown();
    if (!md) {
      setStatus('未检测到 ChatGPT 回复内容，请等待日报生成完成后再点击回传。');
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

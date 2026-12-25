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

  function isElementVisible(el) {
    if (!el) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryAllCandidatesDeep(selectors) {
    const seen = new Set();
    const results = [];

    const collect = (root) => {
      for (const sel of selectors) {
        let nodes = [];
        try {
          nodes = Array.from(root.querySelectorAll(sel));
        } catch {
          continue;
        }
        for (const el of nodes) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      }
    };

    collect(document);
    if (results.length > 0) return results;

    // 兜底：若页面使用 Web Component open shadowRoot 包裹输入框，跳过本扩展自身根节点
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let cur = walker.currentNode;
    while (cur) {
      if (cur.id !== 'showworker-gemini-bridge-root' && cur.shadowRoot) {
        collect(cur.shadowRoot);
      }
      cur = walker.nextNode();
    }
    return results;
  }

  function getEditorText(editor) {
    if (!editor) return '';
    const raw =
      editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT'
        ? editor.value || ''
        : editor.innerText || editor.textContent || '';
    return raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  }

  function isEditorFilledWithPrompt(editor, promptText) {
    if (!editor) return false;
    const actualNoWs = getEditorText(editor).replace(/\s+/g, '');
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

    // 防止输入框占位文案造成假阳性
    const probeLen = Math.min(10, targetNoWs.length);
    const probe = targetNoWs.slice(0, probeLen);
    return actualNoWs.includes(probe);
  }

  function findGeminiEditor() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'rich-textarea [contenteditable="plaintext-only"]',
      'rich-textarea [contenteditable=""]',
      'div.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][contenteditable="plaintext-only"]',
      'div[role="textbox"][contenteditable=""]',
      '[contenteditable="true"][aria-label]',
      '[contenteditable="true"][data-placeholder]',
      '[contenteditable="plaintext-only"]',
      'textarea[aria-label]',
      'textarea[placeholder]',
      'textarea',
    ];
    const all = queryAllCandidatesDeep(selectors).filter((el) => {
      if (el.closest?.('#showworker-gemini-bridge-root')) return false;
      if (el.closest?.('nav, aside, [role="menu"], [role="listbox"], .cdk-overlay-container')) {
        return false;
      }
      if (el.disabled || el.readOnly || el.getAttribute?.('aria-disabled') === 'true') {
        return false;
      }
      if (!isElementVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.height >= 16;
    });
    if (all.length === 0) return null;

    let bestEl = null;
    let bestScore = -Infinity;
    for (const el of all) {
      let score = 0;
      const rect = el.getBoundingClientRect();
      const hint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-placeholder') || ''}`;
      if (el.closest?.('rich-textarea')) score += 100;
      if (el.classList?.contains('ql-editor')) score += 50;
      if (el.getAttribute?.('role') === 'textbox') score += 40;
      if (/输入|提示|问|关联应用|prompt|ask|gemini|message|skill|@/i.test(hint)) score += 60;
      if (/搜索|查找|筛选|search|filter/i.test(hint)) score -= 220;
      if (el.closest?.('[role="dialog"]')) score -= 80;
      score += Math.min(40, rect.width / 30);
      score += Math.min(20, rect.top / 60);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
    return bestEl;
  }

  function getButtonVisibleLabel(btn) {
    if (!btn) return '';
    const clone = btn.cloneNode(true);
    clone
      .querySelectorAll(
        'mat-icon, svg, .google-symbols, .material-symbols-outlined, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, .sr-only',
      )
      .forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function getButtonIconName(btn) {
    const icon = btn.querySelector(
      'mat-icon, [fonticon], [data-mat-icon-name], .google-symbols, .material-symbols-outlined, .material-icons',
    );
    return (
      icon?.getAttribute('fonticon') ||
      icon?.getAttribute('data-mat-icon-name') ||
      icon?.textContent ||
      ''
    )
      .trim()
      .toLowerCase();
  }

  const NON_SEND_LABEL_RE =
    /麦克风|语音|听写|mic|voice|dictat|添加|上传|附件|图片|文件|add|upload|attach|plus|展开|收起|expand|collapse|工具|tools|停止|stop|模型|模式|思考|选择|切换|设置|反馈|帮助|下载|新对话|复制|编辑|分享|取消|关闭|对话|任务|自动|日常|深入|复杂|model|mode|picker|selector|dropdown|menu|think|reason|effort|agent|skill|feedback|help|download|setting|new.?chat|copy|edit|share|cancel|close|neon|carbon|helium|flash|live|audio|camera|screen/i;
  const EXPLICIT_SEND_LABEL_RE = /^(?:发送|发送消息|提交|send|send\s*message|send\s*prompt|submit)$/i;
  const SEND_ICON_NAMES = new Set([
    'send',
    'send_rounded',
    'arrow_upward',
    'arrow_upward_alt',
    'north',
    'arrow_forward',
  ]);

  function isForbiddenSendButton(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return true;
    if (!isElementVisible(btn)) return true;
    if (
      btn.closest?.(
        '#showworker-gemini-bridge-root, [role="menu"], [role="listbox"], [role="dialog"], .cdk-overlay-container, mat-menu-panel, nav, aside, bard-mode-switcher, model-picker, [data-test-id*="mode-switcher"], [data-test-id*="model-picker"]',
      )
    ) {
      return true;
    }

    // 严禁点击下拉触发器（例如新版 Gemini 输入栏里的 `Neon 高 ^` 模型选择按钮）与标签切换按钮
    if (btn.hasAttribute('aria-haspopup') || btn.hasAttribute('aria-expanded')) {
      return true;
    }
    const role = (btn.getAttribute('role') || '').toLowerCase();
    if (['tab', 'radio', 'menuitem', 'option', 'switch', 'combobox', 'listbox'].includes(role)) {
      return true;
    }

    const clsAndTest = `${btn.className || ''} ${btn.getAttribute('data-test-id') || ''} ${btn.getAttribute('data-testid') || ''}`;
    if (/mode-switch|model-pick|picker|dropdown|menu-trigger|bard-mode|feedback/i.test(clsAndTest)) {
      return true;
    }

    const ariaMeta = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('mattooltip') || ''} ${btn.getAttribute('title') || ''}`.trim();
    const visibleLabel = getButtonVisibleLabel(btn);

    if (visibleLabel && !EXPLICIT_SEND_LABEL_RE.test(visibleLabel)) {
      return true;
    }
    if (
      ariaMeta &&
      NON_SEND_LABEL_RE.test(ariaMeta) &&
      !/发送消息|发送给|send\s*message|send\s*prompt|send\s*to/i.test(ariaMeta)
    ) {
      return true;
    }
    return false;
  }

  function findComposerContainer(editor) {
    if (!editor) return null;
    const semantic = editor.closest?.(
      'input-container, .input-area-container, .text-input-field, .input-box, form, fieldset',
    );
    if (semantic) return semantic;

    let node = editor.parentElement;
    for (let depth = 0; depth < 6 && node && node !== document.body; depth += 1) {
      const btnCount = node.querySelectorAll('button').length;
      const rect = node.getBoundingClientRect();
      if (btnCount >= 2 && rect.height <= 260 && rect.width >= 200) {
        return node;
      }
      node = node.parentElement;
    }
    return editor.parentElement?.parentElement?.parentElement || null;
  }

  function findGeminiSendButton() {
    const editor = findGeminiEditor();
    const editorRect = editor ? editor.getBoundingClientRect() : null;
    const container = findComposerContainer(editor);

    const selectors = [
      'button.send-button',
      '.send-button-container button',
      'send-button button',
      'button[data-test-id*="send"]',
      'button[data-testid*="send"]',
      'button[data-test-id*="submit"]',
      'button[data-testid*="submit"]',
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
      const buttons = queryAllCandidatesDeep([sel]).filter((btn) => !isForbiddenSendButton(btn));
      if (buttons.length > 0) {
        if (container) {
          const inContainer = buttons.find((b) => container.contains(b));
          if (inContainer) return inContainer;
        }
        return buttons[buttons.length - 1];
      }
    }

    // 兼容新版 Gemini 界面（圆形 ↑ / 纸飞机图标提交按钮）
    const iconBtns = queryAllCandidatesDeep(['button']).filter((btn) => {
      if (isForbiddenSendButton(btn)) return false;
      const iconName = getButtonIconName(btn);
      return SEND_ICON_NAMES.has(iconName);
    });
    if (iconBtns.length > 0) {
      if (container) {
        const inContainer = iconBtns.find((b) => container.contains(b));
        if (inContainer) return inContainer;
      }
      return iconBtns[iconBtns.length - 1];
    }

    // 仅在输入框确实已有文本时，才允许在输入栏右侧寻找紧凑的纯图标 submit / 发送按钮（绝不误点 `Neon 高 ^` 模型菜单）
    if (container && editor && getEditorText(editor).length > 0) {
      const candidates = Array.from(container.querySelectorAll('button')).filter((btn) => {
        if (isForbiddenSendButton(btn)) return false;
        const rect = btn.getBoundingClientRect();
        const isCompactIcon = rect.width <= 60 && rect.height <= 60 && Math.abs(rect.width - rect.height) <= 18;
        const isRightSide = editorRect ? rect.left >= editorRect.left + editorRect.width * 0.45 : true;
        const isSubmit = (btn.getAttribute('type') || '').toLowerCase() === 'submit';
        const hasIcon = Boolean(
          btn.querySelector(
            'svg, mat-icon, [fonticon], [data-mat-icon-name], .google-symbols, .material-symbols-outlined, .material-icons',
          ),
        );
        return isSubmit || (isCompactIcon && isRightSide && hasIcon && getButtonVisibleLabel(btn) === '');
      });
      if (candidates.length > 0) {
        const submitBtn = candidates.find(
          (b) => (b.getAttribute('type') || '').toLowerCase() === 'submit',
        );
        if (submitBtn) return submitBtn;
        candidates.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return candidates[candidates.length - 1];
      }
    }
    return null;
  }

  function editorStillHasText(expectedPrompt = '') {
    const editor = findGeminiEditor();
    if (!editor) return false;
    if (expectedPrompt) {
      return isEditorFilledWithPrompt(editor, expectedPrompt);
    }
    return getEditorText(editor).length > 0;
  }

  function dismissOpenOverlayMenus() {
    const menuOpen = document.querySelector(
      '.cdk-overlay-container [role="menu"], .cdk-overlay-container [role="listbox"], .cdk-overlay-backdrop-showing, [role="listbox"].mention-menu',
    );
    if (!menuOpen) return false;
    const escInit = {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    };
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', escInit));
    document.dispatchEvent(new KeyboardEvent('keydown', escInit));
    const backdrop = document.querySelector('.cdk-overlay-backdrop-showing');
    if (backdrop) {
      backdrop.click();
    }
    return true;
  }

  function triggerEnterOnEditor(expectedPrompt = '') {
    const editor = findGeminiEditor();
    if (!editor) return;
    if (expectedPrompt ? !isEditorFilledWithPrompt(editor, expectedPrompt) : getEditorText(editor).length === 0) {
      return;
    }
    dismissOpenOverlayMenus();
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
      '[data-message-author-role="user"]',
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
        if (editor && getEditorText(editor).length > 0) {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
          editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      await sleep(300);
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

  function selectAllInEditor(editor, clearExisting = false) {
    editor.focus();
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      editor.select?.();
      if (clearExisting) {
        try {
          document.execCommand('delete', false);
        } catch {
          // ignore
        }
      }
      return;
    }

    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (clearExisting && getEditorText(editor).length > 0) {
        document.execCommand('delete', false);
      }
    } catch {
      // ignore
    }
  }

  function setNativeTextareaValue(editor, promptText) {
    const proto =
      editor.tagName === 'INPUT'
        ? window.HTMLInputElement.prototype
        : window.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(editor, promptText);
    } else {
      editor.value = promptText;
    }
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: promptText }),
    );
    editor.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function replaceEditorParagraphsSafe(editor, promptText) {
    // 使用 replaceChildren 避免触发 Google Trusted Types 对 innerHTML 的拦截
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
    editor.classList?.remove('ql-blank');
    editor.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromPaste',
        data: promptText,
      }),
    );
    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertFromPaste',
        data: promptText,
      }),
    );
    editor.dispatchEvent(new Event('compositionend', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function fillPromptIntoEditorAsync(promptText) {
    if (dismissOpenOverlayMenus()) {
      await sleep(120);
    }

    let editor = findGeminiEditor();
    if (!editor) {
      return { ok: false, method: 'no-editor' };
    }

    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      editor.focus();
      setNativeTextareaValue(editor, promptText);
      await sleep(120);
      editor = findGeminiEditor() || editor;
      return {
        ok: isEditorFilledWithPrompt(editor, promptText),
        method: 'textarea',
      };
    }

    const ensureCleanFocus = (el) => {
      el.focus();
      if (document.activeElement !== el) {
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        el.click();
        el.focus();
      }
    };

    const verifyStable = async () => {
      await sleep(160);
      let cur = findGeminiEditor();
      if (!isEditorFilledWithPrompt(cur, promptText)) return false;
      await sleep(100);
      cur = findGeminiEditor();
      return isEditorFilledWithPrompt(cur, promptText);
    };

    // 策略 1：合成 ClipboardEvent('paste')（对新版 Gemini / Quill / ProseMirror 最稳，且不触发 @ 联想菜单）
    try {
      ensureCleanFocus(editor);
      selectAllInEditor(editor, getEditorText(editor).length > 0);
      if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
        const dt = new DataTransfer();
        dt.setData('text/plain', promptText);
        const pasteEv = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        editor.dispatchEvent(pasteEv);
        if (await verifyStable()) {
          return { ok: true, method: 'paste' };
        }
      }
    } catch {
      // fallback to execCommand
    }

    // 策略 2：Chromium 原生 execCommand('insertText')（真实经过 beforeinput -> DOM -> input -> 编辑器内部模型）
    try {
      editor = findGeminiEditor();
      if (editor) {
        ensureCleanFocus(editor);
        selectAllInEditor(editor, getEditorText(editor).length > 0);
        document.execCommand('insertText', false, promptText);
        if (await verifyStable()) {
          return { ok: true, method: 'execCommand' };
        }
      }
    } catch {
      // fallback to Trusted-Types-safe DOM write
    }

    // 策略 3：Trusted-Types 安全 DOM 写入 + 完整编辑事件（绝不使用 innerHTML）
    try {
      editor = findGeminiEditor();
      if (editor) {
        ensureCleanFocus(editor);
        replaceEditorParagraphsSafe(editor, promptText);
        if (await verifyStable()) {
          return { ok: true, method: 'dom' };
        }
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
      'button[mattooltip*="停止"]',
      'button[mattooltip*="Stop"]',
      'button[data-test-id*="stop"]',
      'button[data-testid*="stop"]',
      'button.stop-button',
      'mat-icon[fonticon="stop"]',
      'mat-icon[fonticon="stop_circle"]',
      'mat-icon[data-mat-icon-name="stop"]',
      '.stop-icon',
    ];
    for (const sel of stopSelectors) {
      const el = document.querySelector(sel);
      if (isElementVisible(el)) {
        return true;
      }
    }
    const symIcons = document.querySelectorAll(
      'span.google-symbols, span.material-symbols-outlined, span.material-icons',
    );
    for (const el of symIcons) {
      if (/^stop(_circle)?$/i.test((el.textContent || '').trim()) && isElementVisible(el)) {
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
    let anyFillSucceeded = false;

    for (let round = 1; round <= maxRounds; round += 1) {
      if (hasGeminiSubmissionStarted(baseline)) {
        return { submitted: true, filled: true };
      }

      dismissOpenOverlayMenus();

      // 若页面水合或框架状态重置把输入框冲清空了，自动用三级策略重新填入并校验
      if (!editorStillHasText(promptText)) {
        setStatus(
          round === 1
            ? '✍️ 正在填入日报素材...'
            : `⏳ 输入框尚未保留内容，第 ${round}/${maxRounds} 次重新填入并提交...`,
        );
        const fillRes = await fillPromptIntoEditorAsync(promptText);
        if (!fillRes.ok) {
          await sleep(1000);
          continue;
        }
        anyFillSucceeded = true;
        await sleep(350);
      } else {
        anyFillSucceeded = true;
      }

      // 再次确认文本真实在框内，严禁在空框状态下点击任何按钮
      if (!editorStillHasText(promptText)) {
        await sleep(600);
        continue;
      }

      const sendBtn = await waitForGeminiSendButtonReady(round === 1 ? 6500 : 4500);
      if (sendBtn && editorStillHasText(promptText)) {
        dismissOpenOverlayMenus();
        sendBtn.click();
      } else if (editorStillHasText(promptText)) {
        triggerEnterOnEditor(promptText);
      }

      // 观察最多 4.8 秒，等待真实发送信号（停止按钮 / 用户气泡 / 新回复 / 会话 URL 变更）
      const confirmDeadline = Date.now() + 4800;
      let triedEnterFallback = false;
      while (Date.now() < confirmDeadline) {
        await sleep(350);
        if (hasGeminiSubmissionStarted(baseline)) {
          return { submitted: true, filled: true };
        }
        // 点击按钮 1.2 秒后文本仍原封不动留在输入框里，补一次 Enter（先关掉可能弹出的 @ 列表）
        if (
          !triedEnterFallback &&
          Date.now() > confirmDeadline - 3600 &&
          editorStillHasText(promptText)
        ) {
          triedEnterFallback = true;
          triggerEnterOnEditor(promptText);
        }
      }

      if (round < maxRounds) {
        setStatus(`⏳ 暂未确认发出，正在进行第 ${round + 1}/${maxRounds} 次自动重试...`);
        await sleep(1000);
      }
    }
    return {
      submitted: hasGeminiSubmissionStarted(baseline),
      filled: anyFillSucceeded || editorStillHasText(promptText),
    };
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

      dismissOpenOverlayMenus();

      // 直接在当前已打开的同一个标签页与对话中继续发送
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

      const fillRes = await fillPromptIntoEditorAsync(pending.prompt);
      if (!fillRes.ok && !findGeminiEditor()) {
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

      const taskMeta = {
        taskKind: pending.taskKind || '',
        requestId: pending.requestId || '',
      };

      if (pending.autoSubmit) {
        await sleep(350);
        const result = await submitGeminiWithNetworkRetry(pending.prompt, baseline);
        if (result.submitted) {
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          } else {
            setStatus(`已自动填入并发送 ${pending.dateLabel || ''} 素材，完成后点击下方按钮回传。`);
          }
        } else if (!result.filled) {
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          }
          setStatus(
            '⚠️ 未能自动写入新版 Gemini 输入框，素材已复制在剪贴板中，请直接在输入框按 Ctrl+V 粘贴并发送（发送后将自动回传）！',
          );
        } else {
          if (!editorStillHasText(pending.prompt)) {
            await fillPromptIntoEditorAsync(pending.prompt);
          }
          if (pending.autoReturn) {
            startAutoReturnWatcher(pending.dateLabel || '', baseline, taskMeta);
          }
          setStatus(
            '⚠️ 自动点击发送未确认成功，日报素材已保留在输入框中；请手动点发送，完成后将自动回传！',
          );
        }
      } else if (fillRes.ok) {
        setStatus(`已填入 ${pending.dateLabel || ''} 日报素材，请核对后发送，完成后点下方按钮回传。`);
      } else {
        setStatus(
          '⚠️ 未能自动写入新版 Gemini 输入框，素材已复制在剪贴板中，请直接按 Ctrl+V 粘贴。',
        );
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

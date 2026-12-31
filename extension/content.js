(() => {
  if (window.__geminiOffloadContentLoaded) return;
  window.__geminiOffloadContentLoaded = true;

  const INPUT_SELECTOR = 'rich-textarea [contenteditable="true"], [role="textbox"]';
  const MODE_BUTTON_SELECTOR = '[data-test-id="bard-mode-menu-button"]';
  const SEND_BUTTON_SELECTOR =
    'button[aria-label="发送"]:not([disabled]):not([aria-disabled="true"]), button[aria-label="Send message"]:not([disabled]):not([aria-disabled="true"]), button[aria-label="Send"]:not([disabled]):not([aria-disabled="true"]), button.send-button:not([disabled]):not([aria-disabled="true"])';
  const STOP_BUTTON_SELECTOR =
    'button[aria-label*="Stop"], button[aria-label*="停止"], button[data-test-id="stop-button"]';
  const RESPONSE_SELECTORS = [
    'model-response',
    '[data-test-id="model-response"], [data-message-author-role="model"], [data-message-author-role="assistant"]',
    'response-container',
    'message-content',
    '.markdown.markdown-main-panel, .markdown-main-panel, structured-content-container, .model-response-text',
    'main .markdown, [role="main"] .markdown',
  ];

  function queryAllDeep(selector, root = document) {
    const out = [];
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || !cur.querySelectorAll) continue;
      let matches = [];
      try {
        matches = cur.querySelectorAll(selector);
      } catch {
        matches = [];
      }
      for (const el of matches) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      const all = cur.querySelectorAll('*');
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (all[i].shadowRoot) stack.push(all[i].shadowRoot);
      }
    }
    return out;
  }

  function isExcludedResponseNode(el) {
    return Boolean(
      el.closest(
        'model-thoughts, [class*="thought"], [data-test-id*="thought"], user-query, [class*="user-query"], nav, aside, header, rich-textarea, #agy-offload-island',
      ),
    );
  }

  function findResponseNodesWithSelector() {
    for (const sel of RESPONSE_SELECTORS) {
      const nodes = queryAllDeep(sel).filter((el) => !isExcludedResponseNode(el));
      if (nodes.length > 0) {
        return { selector: sel, nodes };
      }
    }
    return { selector: null, nodes: [] };
  }

  function findResponseNodes() {
    return findResponseNodesWithSelector().nodes;
  }

  function probeMainDom() {
    const scope = document.querySelector('main, [role="main"], chat-window, bard-sidenav-content') || document.body;
    if (!scope) return null;
    const customTags = new Set();
    const testIds = new Set();
    for (const el of scope.querySelectorAll('*')) {
      const tag = el.tagName.toLowerCase();
      if (tag.includes('-') && customTags.size < 25) customTags.add(tag);
      const tid = el.getAttribute('data-test-id');
      if (tid && testIds.size < 25) testIds.add(tid);
    }
    return {
      customTags: [...customTags],
      testIds: [...testIds],
    };
  }

  const MODEL_MATCHERS = {
    auto: /自动|Auto/i,
    hydrogen: /Hydrogen/i,
    neon: /Neon/i,
    carbon: /Carbon/i,
  };

  const THINKING_LABEL_MATCHERS = {
    low: /低|\bLow\b/i,
    medium: /中|\bMedium\b/i,
    high: /高|\bHigh\b/i,
  };

  const THINKING_ITEM_MATCHERS = {
    low: /^低(\s|$)|\bLow\b/i,
    medium: /^中(\s|$)|\bMedium\b/i,
    high: /^高(\s|$)|\bHigh\b/i,
  };

  const sleep = (ms) => {
    // Delegate timers to the MV3 Service Worker whenever the window/tab is hidden or occluded on Windows.
    if (document.visibilityState === 'hidden' && typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      return chrome.runtime
        .sendMessage({ type: 'SW_SLEEP', ms })
        .catch(() => new Promise((r) => setTimeout(r, ms)));
    }
    return new Promise((r) => setTimeout(r, ms));
  };

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (el.offsetParent !== null && rect.width > 0 && rect.height > 0) return true;
    // Minimized Chrome windows can report 0x0 rects; fall back to ancestor computed style check.
    if (window.innerWidth === 0 || window.innerHeight === 0) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const st = window.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    }
    return false;
  }

  async function waitForElement(selector, timeoutMs = 15000, assertActive = () => {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      assertActive();
      const el = document.querySelector(selector);
      if (isVisible(el)) return el;
      await sleep(250);
    }
    return null;
  }

  function assertNotBlocked() {
    const url = location.href;
    const captcha = document.querySelector('iframe[src*="recaptcha"], iframe[src*="turnstile"]');
    if (url.includes('accounts.google.com') || url.includes('/sorry/') || isVisible(captcha)) {
      throw new Error('Gemini Web requires manual sign-in or human verification in this tab.');
    }
  }

  function getCurrentModelLabel() {
    const btn = document.querySelector(MODE_BUTTON_SELECTOR);
    if (!isVisible(btn)) return null;
    return (btn.innerText || '').replace(/\s+/g, ' ').trim() || null;
  }

  async function closeMenus() {
    for (let i = 0; i < 3; i += 1) {
      const backdrops = [...document.querySelectorAll('.cdk-overlay-backdrop')];
      if (backdrops.length > 0) {
        backdrops[backdrops.length - 1].click();
        await sleep(150);
      }
      const openRadio = [...document.querySelectorAll('[role="menuitemradio"]')].find(isVisible);
      if (!openRadio) break;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(150);
    }
  }

  async function openModeMenu() {
    const existing = [...document.querySelectorAll('[role="menuitemradio"]')].find(isVisible);
    if (existing) return true;
    const btn = await waitForElement(MODE_BUTTON_SELECTOR, 5000);
    if (!btn) return false;
    btn.click();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if ([...document.querySelectorAll('[role="menuitemradio"]')].some(isVisible)) return true;
      await sleep(150);
    }
    return false;
  }

  async function detectCatalog() {
    const opened = await openModeMenu();
    if (!opened) return null;

    const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter(isVisible);
    const unlockedModels = [];
    const lockedModels = [];

    for (const r of radios) {
      const txt = (r.innerText || '').replace(/\s+/g, ' ').trim();
      const testId = r.getAttribute('data-test-id') || '';
      const disabled = r.getAttribute('aria-disabled') === 'true';

      let key = null;
      for (const [k, re] of Object.entries(MODEL_MATCHERS)) {
        if (re.test(txt)) {
          key = k;
          break;
        }
      }
      if (!key) continue;

      if (/upsell/i.test(testId) || disabled) lockedModels.push(key);
      else unlockedModels.push(key);
    }

    await closeMenus();

    let tier = 'free';
    if (unlockedModels.includes('carbon')) tier = 'ultra';
    else if (unlockedModels.includes('neon')) tier = 'pro';

    return { tier, unlockedModels, lockedModels };
  }

  async function selectModelAndThinking(targetModel, thinkingLevel, assertActive = () => {}) {
    assertActive();
    const btn = await waitForElement(MODE_BUTTON_SELECTOR, 5000, assertActive);
    if (!btn) return { activeModel: null, skippedMenu: false };

    const cur = getCurrentModelLabel() || '';
    const modelMatcher = targetModel ? MODEL_MATCHERS[targetModel] : null;
    const modelOk = !modelMatcher || modelMatcher.test(cur);
    const hasMedOrHigh = /中|高|\bMedium\b|\bHigh\b/i.test(cur);
    const thinkOk =
      !thinkingLevel ||
      (thinkingLevel === 'low'
        ? !hasMedOrHigh
        : THINKING_LABEL_MATCHERS[thinkingLevel]?.test(cur) ?? false);

    if (modelOk && thinkOk) {
      return { activeModel: cur, skippedMenu: true };
    }

    assertActive();
    if (!modelOk && (await openModeMenu())) {
      assertActive();
      const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter(isVisible);
      for (const r of radios) {
        const txt = (r.innerText || '').replace(/\s+/g, ' ').trim();
        const tid = r.getAttribute('data-test-id') || '';
        if (modelMatcher.test(txt) && !/upsell/i.test(tid)) {
          if (r.getAttribute('aria-checked') !== 'true') {
            assertActive();
            r.click();
            await sleep(400);
            assertActive();
          }
          break;
        }
      }
      await closeMenus();
    }

    assertActive();
    if (thinkingLevel) {
      const curAfter = getCurrentModelLabel() || '';
      const alreadyThinking = THINKING_LABEL_MATCHERS[thinkingLevel]?.test(curAfter) ?? false;
      if (!alreadyThinking && (await openModeMenu())) {
        const thinkMenu = [...document.querySelectorAll('[role="menuitem"]')].find(
          (el) => isVisible(el) && /思考等级|Thinking/i.test(el.innerText || ''),
        );
        if (thinkMenu) {
          assertActive();
          thinkMenu.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          thinkMenu.click();
          await sleep(350);
          assertActive();
          const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter(isVisible);
          const itemRe = THINKING_ITEM_MATCHERS[thinkingLevel];
          for (const r of radios) {
            const txt = (r.innerText || '').replace(/\s+/g, ' ').trim();
            if (itemRe.test(txt)) {
              if (r.getAttribute('aria-checked') !== 'true') {
                assertActive();
                r.click();
                await sleep(300);
                assertActive();
              }
              break;
            }
          }
        }
        await closeMenus();
      }
    }

    return { activeModel: getCurrentModelLabel(), skippedMenu: false };
  }

  function setQuillPrompt(inputBox, prompt) {
    // Background (active: false) tabs cannot rely on document.execCommand because document.hasFocus() is false.
    // Rebuilding Quill's <p> children + removing ql-blank + dispatching InputEvent works even when unfocused.
    const lines = String(prompt).replace(/\r\n/g, '\n').split('\n');
    const nodes = lines.map((line) => {
      const p = document.createElement('p');
      if (line.length === 0) {
        p.appendChild(document.createElement('br'));
      } else {
        p.textContent = line;
      }
      return p;
    });

    inputBox.classList.remove('ql-blank');
    inputBox.replaceChildren(...nodes);
    inputBox.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: prompt,
      }),
    );
    inputBox.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function insertAndSubmit(inputBox, prompt, prevCount, assertActive = () => {}) {
    assertActive();
    const startPath = location.pathname;
    const prevUserQueries = document.querySelectorAll('user-query').length;

    assertActive();
    inputBox.click();
    assertActive();
    inputBox.focus();

    let inserted = false;
    if (document.hasFocus()) {
      assertActive();
      document.execCommand('selectAll', false);
      assertActive();
      const ok = document.execCommand('insertText', false, prompt);
      inserted = Boolean(ok && (inputBox.innerText || '').trim().length > 0);
    }

    if (!inserted) {
      assertActive();
      setQuillPrompt(inputBox, prompt);
    }

    // Give Quill's MutationObserver + Angular change detection a moment to enable Send.
    await sleep(300);

    const deadline = Date.now() + 14000;
    let attempts = 0;
    while (Date.now() < deadline) {
      assertActive();
      attempts += 1;
      if (attempts > 1) {
        throw new Error('Gemini submission state is uncertain; refusing to send the prompt again.');
      }
      const sendBtn = document.querySelector(SEND_BUTTON_SELECTOR);
      if (isVisible(sendBtn)) {
        assertActive();
        sendBtn.click();
      } else {
        assertActive();
        const liveEl = document.querySelector(INPUT_SELECTOR) || inputBox;
        liveEl.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
        );
      }

      await sleep(600);
      assertActive();

      // Re-query the live editor node in case Angular remounted <rich-textarea> on /app -> /app/<id>.
      const liveInput = document.querySelector(INPUT_SELECTOR);
      const remaining = liveInput ? (liveInput.innerText || '').trim() : '';
      const responses = findResponseNodes().length;
      const userQueries = document.querySelectorAll('user-query').length;
      const generating = isVisible(document.querySelector(STOP_BUTTON_SELECTOR));
      const navigatedToChat =
        startPath === '/app' && location.pathname.startsWith('/app/') && location.pathname.length > 5;

      if (
        !inputBox.isConnected ||
        remaining === '' ||
        responses > prevCount ||
        userQueries > prevUserQueries ||
        generating ||
        navigatedToChat
      ) {
        return;
      }

      // If Quill's MutationObserver had not attached yet on the first write, re-trigger once cleanly.
    }

    const dbgBtn = [...document.querySelectorAll('button')]
      .map((b) => b.getAttribute('aria-label'))
      .filter((a) => a && /发送|Send|麦克风|Mic|停止|Stop/i.test(a))
      .slice(0, 5)
      .join(',');
    throw new Error(
      `Failed to submit prompt to Gemini Web (vis=${document.visibilityState}, focus=${document.hasFocus()}, btns=[${dbgBtn}]).`,
    );
  }

  function domToMarkdown(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();
    if (tag === 'button' || node.getAttribute('role') === 'button' || node.classList?.contains('code-block-decoration')) {
      return '';
    }
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';

    if (tag === 'pre') {
      const code = node.querySelector('code');
      const m = (code?.className || '').match(/language-([\w-]+)/);
      const lang = m ? m[1] : '';
      const raw = (code ? code.textContent : node.textContent || '').replace(/\n+$/, '');
      return `\n\n\`\`\`${lang}\n${raw}\n\`\`\`\n\n`;
    }

    if (tag === 'code') {
      return `\`${node.textContent || ''}\``;
    }

    if (tag === 'table') {
      const rows = [...node.querySelectorAll('tr')].map((tr) =>
        [...tr.querySelectorAll('th, td')].map((cell) =>
          [...cell.childNodes].map(domToMarkdown).join('').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|'),
        ),
      );
      if (rows.length === 0) return '';
      const header = rows[0];
      const sep = header.map(() => '---');
      const lines = [
        `| ${header.join(' | ')} |`,
        `| ${sep.join(' | ')} |`,
        ...rows.slice(1).map((r) => `| ${r.join(' | ')} |`),
      ];
      return `\n\n${lines.join('\n')}\n\n`;
    }

    const inner = [...node.childNodes].map(domToMarkdown).join('');

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      return `\n\n${'#'.repeat(level)} ${inner.trim()}\n\n`;
    }
    if (tag === 'strong' || tag === 'b') {
      const t = inner.trim();
      return t ? `**${t}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
      const t = inner.trim();
      return t ? `*${t}*` : '';
    }
    if (tag === 'blockquote') {
      const quoted = inner
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }
    if (tag === 'li') {
      const t = inner.trim().replace(/\n+/g, '\n  ');
      return t ? `- ${t}\n` : '';
    }
    if (tag === 'ul' || tag === 'ol') {
      return `\n\n${inner.trim()}\n\n`;
    }
    if (tag === 'p') {
      const t = inner.trim();
      return t ? `${t}\n\n` : '';
    }
    if (tag === 'div' || tag === 'section' || tag === 'article') {
      return inner;
    }

    return inner;
  }

  function extractLatestResponse() {
    const nodes = findResponseNodes();
    const target = nodes[nodes.length - 1];
    if (!target) return '';

    const root =
      target.matches('message-content, .markdown, .model-response-text, .markdown-main-panel')
        ? target
        : target.querySelector('message-content, .markdown-main-panel, .markdown, .model-response-text') || target;
    const md = domToMarkdown(root)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return md || (root.textContent || '').trim();
  }

  async function startFreshChatInSpa(assertActive = () => {}) {
    assertActive();
    if (location.pathname === '/app' && findResponseNodes().length === 0) {
      return;
    }

    const newChatEl = [
      ...document.querySelectorAll(
        '[data-test-id="new-chat-button"] a, [data-test-id="new-chat-button"] button, [data-test-id="new-chat-button"], a[href="/app"], button[aria-label*="新对话"], a[aria-label*="新对话"], button[aria-label*="New chat"], a[aria-label*="New chat"]',
      ),
    ].find(isVisible);

    if (newChatEl) {
      assertActive();
      newChatEl.click();
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        assertActive();
        await sleep(200);
        assertActive();
        if (
          location.pathname === '/app' &&
          findResponseNodes().length === 0
        ) {
          await sleep(300);
          assertActive();
          return;
        }
      }
    }
  }

  const jobs = new Map();

  function pruneJobs() {
    const cutoff = Date.now() - 30000;
    for (const [id, job] of jobs) {
      if (job.terminal && job.terminalAt < cutoff) jobs.delete(id);
    }
    while (jobs.size > 128) {
      const completed = [...jobs].find(([, job]) => job.terminal);
      if (!completed) break;
      jobs.delete(completed[0]);
    }
  }

  function finishJob(job, status, value) {
    if (job.terminal) return;
    pruneJobs();
    job.terminal = true;
    job.status = status;
    job.result = status === 'done' ? value : null;
    job.error = status === 'done' ? null : value;
    job.payload = null;
    job.terminalAt = Date.now();
  }

  function assertJobActive(job) {
    if (job.terminal || Date.now() >= job.leaseUntil) {
      finishJob(job, 'canceled', 'Gemini job lease expired or was canceled.');
      throw new Error(job.error);
    }
  }

  async function startAskJob(jobId, payload, leaseId, leaseMs = 30000) {
    if (!jobId || !leaseId) throw new Error('Job id and lease id are required.');
    pruneJobs();
    const existing = jobs.get(jobId);
    if (existing) {
      if (existing.leaseId !== leaseId) throw new Error('Job id is already bound to another lease.');
      return existing;
    }
    if ([...jobs.values()].some((job) => !job.terminal)) throw new Error('Gemini tab is busy.');
    const job = {
      status: 'running',
      stage: 'init',
      prevCount: 0,
      lastText: '',
      stableTicks: 0,
      activeModel: null,
      skippedMenu: false,
      startedAt: Date.now(),
      leaseId,
      leaseMs,
      leaseUntil: Date.now() + leaseMs,
      timeoutMs: Number(payload.timeoutMs || 120000),
      terminal: false,
      result: null,
      error: null,
    };
    jobs.set(jobId, job);

    try {
      assertJobActive(job);
      assertNotBlocked();

      if (payload.newChat) {
        job.stage = 'new_chat';
        await startFreshChatInSpa(() => assertJobActive(job));
        assertJobActive(job);
      }

      job.stage = 'wait_input';
      const initialInput = await waitForElement(INPUT_SELECTOR, 15000, () => assertJobActive(job));
      assertJobActive(job);
      if (!initialInput) {
        throw new Error('Gemini Web input box is not visible (not signed in or still loading).');
      }

      job.stage = 'select_model';
      const modeInfo = await selectModelAndThinking(payload.targetModel, payload.thinkingLevel, () => assertJobActive(job));
      assertJobActive(job);
      job.activeModel = modeInfo.activeModel;
      job.skippedMenu = modeInfo.skippedMenu;

      // Re-query the live input element AFTER model switching in case Angular remounted <rich-textarea>.
      const inputBox = await waitForElement(INPUT_SELECTOR, 10000, () => assertJobActive(job));
      assertJobActive(job);
      if (!inputBox) {
        throw new Error('Gemini Web input box disappeared after switching model.');
      }

      job.prevCount = findResponseNodes().length;
      job.stage = 'submit';
      assertJobActive(job);
      await insertAndSubmit(inputBox, payload.prompt, job.prevCount, () => assertJobActive(job));
      assertJobActive(job);

      // Hand off streaming completion check to ASK_POLL (driven by background.js every 600ms).
      job.stage = 'waiting_response';
    } catch (err) {
      if (!job.terminal) finishJob(job, 'error', err?.message || String(err));
    }
  }

  function cancelAskJob(jobId, leaseId) {
    const job = jobs.get(jobId);
    if (!job || !leaseId || job.leaseId !== leaseId) return { canceled: false, status: job?.status || 'unknown' };
    finishJob(job, 'canceled', 'Gemini job canceled.');
    return { canceled: true, status: job.status };
  }

  function pollAskJob(jobId, leaseId) {
    const job = jobs.get(jobId);
    if (!job) {
      return { status: 'error', error: 'Job not found in Gemini tab (tab may have reloaded).' };
    }
    if (!leaseId || leaseId !== job.leaseId) return { status: 'error', error: 'Stale job lease.' };
    if (job.terminal) {
      const result = job.status === 'done' ? { status: 'done', result: job.result } : { status: job.status, error: job.error };
      if (Date.now() - job.terminalAt > 30000) jobs.delete(jobId);
      return result;
    }
    job.leaseUntil = Date.now() + job.leaseMs;
    if (Date.now() - job.startedAt > job.timeoutMs) {
      const found = findResponseNodesWithSelector();
      const probe = found.nodes.length === 0 ? ` probe=${JSON.stringify(probeMainDom())}` : '';
      finishJob(job, 'error', `Timed out in stage "${job.stage}" (vis=${document.visibilityState}, selector=${found.selector}, responses=${found.nodes.length}, prev=${job.prevCount}, textLen=${job.lastText.length}${probe}).`);
      return { status: 'error', error: job.error };
    }

    if (job.stage !== 'waiting_response') {
      return {
        status: 'running',
        debug: { stage: job.stage, vis: document.visibilityState },
      };
    }

    try {
      assertNotBlocked();
    } catch (err) {
      finishJob(job, 'error', err.message);
      return { status: 'error', error: job.error };
    }

    const respCount = findResponseNodes().length;
    const generating = isVisible(document.querySelector(STOP_BUTTON_SELECTOR));
    const curText = respCount > job.prevCount ? extractLatestResponse() : '';

    if (respCount > job.prevCount && !generating && curText.length > 0 && curText === job.lastText) {
      job.stableTicks += 1;
      if (job.stableTicks >= 2) {
        const result = {
          ok: true,
          text: curText,
          activeModel: job.activeModel,
          skippedMenu: job.skippedMenu,
        };
        finishJob(job, 'done', result);
        return { status: 'done', result };
      }
    } else {
      job.stableTicks = 0;
    }

    job.lastText = curText;
    return {
      status: 'running',
      debug: {
        stage: job.stage,
        vis: document.visibilityState,
        respCount,
        prevCount: job.prevCount,
        generating,
        textLen: curText.length,
        stableTicks: job.stableTicks,
      },
    };
  }

  // ============================================================================
  // In-Page Control Island (Light/Dark Adaptive)
  // ============================================================================
  let islandEl = null;

  function renderIsland(state) {
    if (!islandEl) {
      islandEl = document.createElement('div');
      islandEl.id = 'agy-offload-island';
      islandEl.innerHTML = `
        <span class="agy-dot" data-state="offline"></span>
        <span class="agy-label">Antigravity 外脑</span>
        <span class="agy-tier"></span>
        <span class="agy-status">未连接</span>
        <button class="agy-btn" data-action="pause" type="button">暂停</button>
        <button class="agy-btn" data-action="refresh" type="button" title="重新识别 Ultra/Pro/Free 会员等级">重检等级</button>
      `;
      document.body.appendChild(islandEl);

      islandEl.querySelector('[data-action="pause"]').addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' }).then((next) => {
          if (next) renderIsland(next);
        }).catch(() => {});
      });

      islandEl.querySelector('[data-action="refresh"]').addEventListener('click', async () => {
        const statusEl = islandEl.querySelector('.agy-status');
        statusEl.textContent = '识别中...';
        try {
          const detectedCatalog = await detectCatalog();
          if (detectedCatalog) {
            await chrome.runtime.sendMessage({
              type: 'REPORT_CATALOG',
              detectedCatalog,
              currentModel: getCurrentModelLabel(),
            });
            statusEl.textContent = `已更新 ${detectedCatalog.tier.toUpperCase()}`;
          } else {
            statusEl.textContent = '未找到菜单';
          }
        } catch {
          statusEl.textContent = '识别失败';
        }
      });
    }

    const dot = islandEl.querySelector('.agy-dot');
    const tierEl = islandEl.querySelector('.agy-tier');
    const statusEl = islandEl.querySelector('.agy-status');
    const pauseBtn = islandEl.querySelector('[data-action="pause"]');

    const tier = state.profile?.tier ? state.profile.tier.toUpperCase() : '';
    tierEl.textContent = tier;
    tierEl.style.display = tier ? 'inline-block' : 'none';

    if (!state.connected) {
      dot.dataset.state = 'offline';
      statusEl.textContent = '未连接';
    } else if (state.paused) {
      dot.dataset.state = 'paused';
      statusEl.textContent = '已暂停';
    } else if (state.busy) {
      dot.dataset.state = 'busy';
      statusEl.textContent = '思考中...';
    } else {
      dot.dataset.state = 'online';
      statusEl.textContent = '就绪';
    }

    pauseBtn.textContent = state.paused ? '恢复' : '暂停';
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      if (msg.type === 'PING') {
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'ISLAND_STATE') {
        renderIsland(msg);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'STATUS') {
        const inputReady = isVisible(document.querySelector(INPUT_SELECTOR));
        const currentModel = inputReady ? getCurrentModelLabel() : null;
        const found = findResponseNodesWithSelector();
        let detectedCatalog = null;
        if (inputReady && msg.refreshTier) {
          detectedCatalog = await detectCatalog();
        }
        sendResponse({
          url: location.href,
          title: document.title,
          inputReady,
          currentModel,
          responseCount: found.nodes.length,
          responseSelector: found.selector,
          domProbe: found.nodes.length === 0 && location.pathname.startsWith('/app/') ? probeMainDom() : null,
          detectedCatalog,
        });
        return;
      }

      if (msg.type === 'ASK_START') {
        try {
          const job = await startAskJob(msg.jobId, msg.payload || {}, msg.leaseId, msg.leaseMs);
          sendResponse({ accepted: true, status: job.status });
        } catch (err) {
          sendResponse({ accepted: false, error: err.message });
        }
        return;
      }

      if (msg.type === 'ASK_POLL') {
        sendResponse(pollAskJob(msg.jobId, msg.leaseId));
        return;
      }

      if (msg.type === 'ASK_CANCEL') {
        sendResponse(cancelAskJob(msg.jobId, msg.leaseId));
        return;
      }
    })();
    return true;
  });

  chrome.runtime.sendMessage({ type: 'GET_ISLAND_STATE' }).then((state) => {
    if (state) renderIsland(state);
  }).catch(() => {});
})();

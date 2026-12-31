import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LOGIN_MARKER,
  USER_DATA_DIR,
  clearAuthMarkers,
  isCannedRefusal,
  loadTierProfile,
  markLoggedIn,
  resolveModelAndThinking,
  saveTierProfile,
} from './tier-store.mjs';

const CDP_URL = process.env.GEMINI_CDP_URL || 'http://127.0.0.1:9222';
const CDP_PORT = Number(new URL(CDP_URL).port || 9222);
const CHROME_MODE = (process.env.GEMINI_CHROME_MODE || 'auto').toLowerCase(); // auto | headless | minimized | visible
const GEMINI_APP_URL = 'https://gemini.google.com/app';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findChromeExecutable() {
  const candidates = [process.env.GEMINI_CHROME_PATH];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
  }
  return candidates.filter(Boolean).find((p) => fs.existsSync(p));
}

async function isCdpAlive() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForCdp(aliveExpected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await isCdpAlive()) === aliveExpected) return true;
    await sleep(250);
  }
  return false;
}

function shouldLaunchHeadless() {
  return CHROME_MODE === 'headless';
}

function shouldLaunchMinimized() {
  if (CHROME_MODE === 'visible' || CHROME_MODE === 'headless') return false;
  if (CHROME_MODE === 'minimized') return true;
  // In auto mode, use real Chrome minimized after first login to avoid HeadlessChrome server stalls.
  return fs.existsSync(LOGIN_MARKER);
}

async function launchChromeBridge({ forceVisible = false } = {}) {
  const chromeExe = findChromeExecutable();
  if (!chromeExe) {
    throw new Error('Chrome executable not found. Install Chrome or set GEMINI_CHROME_PATH.');
  }

  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  const headless = !forceVisible && shouldLaunchHeadless();
  const minimized = !forceVisible && shouldLaunchMinimized();
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${USER_DATA_DIR}`,
    '--window-size=1280,900',
  ];

  if (headless) {
    args.push('--headless=new');
  } else if (minimized) {
    args.push('--start-minimized');
  }
  args.push(GEMINI_APP_URL);

  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: headless,
  });
  child.unref();

  const ready = await waitForCdp(true, 15000);
  if (!ready) {
    throw new Error(`Failed to auto-launch Chrome: CDP port ${CDP_PORT} not ready within 15s.`);
  }
  return { launched: true, headless };
}

class RawCdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', (evt) => {
      try {
        const msg = JSON.parse(String(evt.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result);
        }
      } catch {
        // Ignore malformed CDP events.
      }
    });
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('Node.js 22+ is required for built-in WebSocket CDP fallback.');
    }
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out connecting to Chrome CDP WebSocket'));
      }, 6000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new RawCdpClient(ws));
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'Failed to connect to Chrome CDP WebSocket'));
      });
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 30000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Page evaluation exception');
    }
    return res?.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore.
    }
  }
}

async function openOrFindGeminiTarget({ openIfMissing = true, autoLaunch = true } = {}) {
  let launchedInfo = { launched: false, headless: false };
  if (!(await isCdpAlive())) {
    if (!autoLaunch) throw new Error(`Chrome CDP (${CDP_URL}) is not running.`);
    launchedInfo = await launchChromeBridge();
  }

  // Wait briefly after cold launch for Chrome to finish the initial about:blank -> gemini.google.com process swap.
  const findTarget = async () => {
    const listRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, {
      signal: AbortSignal.timeout(4000),
    });
    const targets = await listRes.json();
    return targets.find(
      (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('https://gemini.google.com'),
    );
  };

  let target = await findTarget();
  if (!target && launchedInfo.launched) {
    const deadline = Date.now() + 10000;
    while (!target && Date.now() < deadline) {
      await sleep(300);
      target = await findTarget();
    }
  }

  if (!target && openIfMissing) {
    const createRes = await fetch(
      `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(GEMINI_APP_URL)}`,
      { method: 'PUT', signal: AbortSignal.timeout(5000) },
    );
    target = await createRes.json();
    await sleep(1500);
    target = (await findTarget()) || target;
  }

  return { target, launchedInfo };
}

async function connectSettledCdp(target, waitIfBlank = true) {
  let activeTarget = target;
  const deadline = Date.now() + 12000;

  while (true) {
    const cdp = await RawCdpClient.connect(activeTarget.webSocketDebuggerUrl);
    const href = await cdp.evalJson('location.href').catch(() => '');
    if (!waitIfBlank || (href && href !== 'about:blank') || Date.now() >= deadline) {
      return cdp;
    }
    cdp.close();
    await sleep(400);
    const listRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, {
      signal: AbortSignal.timeout(4000),
    });
    const targets = await listRes.json();
    const refreshed = targets.find(
      (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('https://gemini.google.com'),
    );
    if (refreshed) activeTarget = refreshed;
  }
}

async function ensureLoggedInOrRevealCdp(cdp, launchedHeadless) {
  const authState = await cdp.evalJson(`(() => {
    const url = location.href;
    const captcha = !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="turnstile"]');
    return { url, needsAuth: url.includes('accounts.google.com') || url.includes('/sorry/') || captcha };
  })()`);

  if (!authState?.needsAuth) return;

  clearAuthMarkers();
  if (launchedHeadless || CHROME_MODE === 'auto' || CHROME_MODE === 'headless') {
    await cdp.send('Browser.close').catch(() => {});
    cdp.close();
    await waitForCdp(false, 8000);
    await launchChromeBridge({ forceVisible: true });
    throw new Error(
      'Gemini Web requires sign-in or verification. Opened a visible Chrome window—complete login manually and retry.',
    );
  }
  throw new Error(
    `Gemini Web is blocked by sign-in or verification (${authState.url}). Complete it manually and retry.`,
  );
}

async function waitForSelector(cdp, selector, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.evalJson(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return !!(el && el.offsetParent !== null); })()`,
    );
    if (ok) return true;
    await sleep(250);
  }
  return false;
}

async function detectTierViaCdp(cdp) {
  const result = await cdp.evalJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const btn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    if (!btn) return null;
    btn.click();
    await sleep(450);
    const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter((el) => el.offsetParent !== null);
    const unlocked = [];
    const locked = [];
    const matchers = [
      ['auto', /自动|Auto/i],
      ['hydrogen', /Hydrogen/i],
      ['neon', /Neon/i],
      ['carbon', /Carbon/i],
    ];
    for (const r of radios) {
      const txt = (r.innerText || '').replace(/\\s+/g, ' ').trim();
      const testId = r.getAttribute('data-test-id') || '';
      const disabled = r.getAttribute('aria-disabled') === 'true';
      const found = matchers.find(([, re]) => re.test(txt));
      if (!found) continue;
      if (/upsell/i.test(testId) || disabled) locked.push(found[0]);
      else unlocked.push(found[0]);
    }
    document.querySelector('.cdk-overlay-backdrop')?.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(150);
    let tier = 'free';
    if (unlocked.includes('carbon')) tier = 'ultra';
    else if (unlocked.includes('neon')) tier = 'pro';
    return { tier, unlocked, locked };
  })()`);

  if (!result) return null;
  return saveTierProfile(result.tier, result.unlocked, result.locked);
}

async function selectModelViaCdp(cdp, targetModel, thinkingLevel) {
  return cdp.evalJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const btn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    if (!btn) return { activeModel: null, skippedMenu: false };

    const modelMatchers = {
      auto: /自动|Auto/i,
      hydrogen: /Hydrogen/i,
      neon: /Neon/i,
      carbon: /Carbon/i,
    };
    const thinkLabelMatchers = { low: /低|\\bLow\\b/i, medium: /中|\\bMedium\\b/i, high: /高|\\bHigh\\b/i };
    const thinkItemMatchers = { low: /^低(\\s|$)|\\bLow\\b/i, medium: /^中(\\s|$)|\\bMedium\\b/i, high: /^高(\\s|$)|\\bHigh\\b/i };

    const targetModel = ${JSON.stringify(targetModel)};
    const thinkingLevel = ${JSON.stringify(thinkingLevel || null)};
    const cur = (btn.innerText || '').replace(/\\s+/g, ' ').trim();

    const modelOk = !targetModel || !modelMatchers[targetModel] || modelMatchers[targetModel].test(cur);
    const thinkOk = !thinkingLevel || !thinkLabelMatchers[thinkingLevel] || thinkLabelMatchers[thinkingLevel].test(cur);
    if (modelOk && thinkOk) return { activeModel: cur, skippedMenu: true };

    const closeMenu = async () => {
      for (let i = 0; i < 3; i += 1) {
        const backdrops = [...document.querySelectorAll('.cdk-overlay-backdrop')];
        if (backdrops.length > 0) {
          backdrops[backdrops.length - 1].click();
          await sleep(150);
        }
        if (!document.querySelector('[role="menuitemradio"]')) break;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(150);
      }
    };

    if (!modelOk) {
      btn.click();
      await sleep(450);
      const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter((el) => el.offsetParent !== null);
      for (const r of radios) {
        const txt = (r.innerText || '').replace(/\\s+/g, ' ').trim();
        const tid = r.getAttribute('data-test-id') || '';
        if (modelMatchers[targetModel].test(txt) && !/upsell/i.test(tid)) {
          if (r.getAttribute('aria-checked') !== 'true') {
            r.click();
            await sleep(400);
          }
          break;
        }
      }
      await closeMenu();
    }

    if (thinkingLevel) {
      const cur2 = (btn.innerText || '').replace(/\\s+/g, ' ').trim();
      if (!thinkLabelMatchers[thinkingLevel].test(cur2)) {
        btn.click();
        await sleep(400);
        const thinkMenu = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
          /思考等级|Thinking/i.test(el.innerText || ''),
        );
        if (thinkMenu) {
          thinkMenu.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          thinkMenu.click();
          await sleep(350);
          const radios = [...document.querySelectorAll('[role="menuitemradio"]')].filter((el) => el.offsetParent !== null);
          for (const r of radios) {
            const txt = (r.innerText || '').replace(/\\s+/g, ' ').trim();
            if (thinkItemMatchers[thinkingLevel].test(txt)) {
              if (r.getAttribute('aria-checked') !== 'true') {
                r.click();
                await sleep(300);
              }
              break;
            }
          }
        }
        await closeMenu();
      }
    }

    return { activeModel: (btn.innerText || '').replace(/\\s+/g, ' ').trim(), skippedMenu: false };
  })()`);
}

export async function cdpGetStatus({ autoLaunch = false, refreshTier = false } = {}) {
  const { target } = await openOrFindGeminiTarget({ openIfMissing: false, autoLaunch });
  if (!target) {
    return {
      transport: 'cdp',
      cdpReachable: true,
      geminiTabOpen: false,
      profile: loadTierProfile(),
      loginMarkerPresent: fs.existsSync(LOGIN_MARKER),
    };
  }

  const cdp = await connectSettledCdp(target, true);
  try {
    const basic = await cdp.evalJson(`(() => ({
      url: location.href,
      title: document.title,
      inputReady: !!(document.querySelector('rich-textarea [contenteditable="true"], [role="textbox"]')?.offsetParent),
      currentModel: (document.querySelector('[data-test-id="bard-mode-menu-button"]')?.innerText || '').replace(/\\s+/g, ' ').trim() || null,
    }))()`);

    let profile = loadTierProfile();
    let freshlyDetected = false;
    let prunedPluginDocs = false;

    if (basic?.inputReady) {
      markLoggedIn();
      if (refreshTier || !profile) {
        const res = await detectTierViaCdp(cdp);
        if (res) {
          profile = res.profile;
          freshlyDetected = true;
          prunedPluginDocs = res.prunedPluginDocs;
        }
      }
    }

    return {
      transport: 'cdp',
      cdpReachable: true,
      geminiTabOpen: true,
      ...basic,
      freshlyDetected,
      prunedPluginDocs,
      profile,
      loginMarkerPresent: fs.existsSync(LOGIN_MARKER),
    };
  } finally {
    cdp.close();
  }
}

export async function cdpAskGemini({ prompt, model = 'best', thinkingLevel, newChat = false, timeoutMs = 180000 }) {
  const { target, launchedInfo } = await openOrFindGeminiTarget({ openIfMissing: true, autoLaunch: true });
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('Failed to acquire Gemini Web page debugger endpoint.');
  }

  const cdp = await connectSettledCdp(target, true);
  try {
    await cdp.send('Page.enable');
    const curUrl = await cdp.evalJson('location.href');
    if (newChat && curUrl.startsWith('https://gemini.google.com/app/')) {
      await cdp.send('Page.navigate', { url: GEMINI_APP_URL });
      await sleep(1200);
    }

    await ensureLoggedInOrRevealCdp(cdp, launchedInfo.headless);

    const inputOk = await waitForSelector(cdp, 'rich-textarea [contenteditable="true"], [role="textbox"]', 15000);
    if (!inputOk) {
      throw new Error('Gemini Web input box did not become visible within 15s.');
    }
    markLoggedIn();
    await waitForSelector(cdp, '[data-test-id="bard-mode-menu-button"]', 5000);

    let profile = loadTierProfile();
    if (!profile) {
      const detected = await detectTierViaCdp(cdp);
      profile = detected?.profile || null;
    }

    const resolved = resolveModelAndThinking(model, thinkingLevel, profile);
    const modeInfo = await selectModelViaCdp(cdp, resolved.targetModel, resolved.thinkingLevel);
    // Ensure any nested Angular CDK menu overlay is dismissed with real CDP Escape.
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    await sleep(150);

    const prevCount = await cdp.evalJson(`document.querySelectorAll('model-response').length`);

    // Focus input box, place caret inside editor, and verify text actually landed before submitting.
    await cdp.evalJson(`(() => {
      document.querySelector('.cdk-overlay-backdrop')?.click();
      const el = document.querySelector('rich-textarea [contenteditable="true"], [role="textbox"]');
      if (!el) return;
      el.click();
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    })()`);
    await cdp.send('Input.insertText', { text: prompt });

    const insertedLen = await cdp.evalJson(`(() => {
      const el = document.querySelector('rich-textarea [contenteditable="true"], [role="textbox"]');
      if (!el) return 0;
      let len = (el.innerText || '').trim().length;
      if (!len) {
        el.focus();
        document.execCommand('insertText', false, ${JSON.stringify(prompt)});
        len = (el.innerText || '').trim().length;
      }
      if (!len) {
        el.textContent = ${JSON.stringify(prompt)};
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(prompt)} }));
        len = (el.innerText || '').trim().length;
      }
      return len;
    })()`);
    if (!insertedLen) {
      throw new Error('Failed to insert prompt text into Gemini Web editor.');
    }

    // Submit with confirmation retry loop.
    const submitDeadline = Date.now() + 12000;
    let submitted = false;
    while (Date.now() < submitDeadline) {
      await cdp.evalJson(`(() => {
        const btn = document.querySelector('button[aria-label="发送"]:not([disabled]):not([aria-disabled="true"]), button[aria-label="Send message"]:not([disabled]):not([aria-disabled="true"]), button[aria-label="Send"]:not([disabled]):not([aria-disabled="true"]), button.send-button:not([disabled]):not([aria-disabled="true"])');
        if (btn && btn.offsetParent !== null) {
          btn.click();
        } else {
          const el = document.querySelector('rich-textarea [contenteditable="true"], [role="textbox"]');
          if (el) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        }
      })()`);
      await sleep(500);
      const state = await cdp.evalJson(`(() => ({
        text: (document.querySelector('rich-textarea [contenteditable="true"], [role="textbox"]')?.innerText || '').trim(),
        responses: document.querySelectorAll('model-response').length,
        generating: !!(document.querySelector('button[aria-label*="Stop"], button[aria-label*="停止"], button[data-test-id="stop-button"]')?.offsetParent),
      }))()`);
      if (state.text === '' || state.responses > prevCount || state.generating) {
        submitted = true;
        break;
      }
    }
    if (!submitted) {
      throw new Error('Failed to submit prompt to Gemini Web (editor did not clear).');
    }

    // Wait for new response node.
    const respDeadline = Date.now() + Math.min(timeoutMs, 120000);
    let appeared = false;
    while (Date.now() < respDeadline) {
      const count = await cdp.evalJson(`document.querySelectorAll('model-response').length`);
      if (count > prevCount) {
        appeared = true;
        break;
      }
      await sleep(400);
    }
    if (!appeared) {
      throw new Error('Timed out waiting for Gemini Web response element.');
    }

    // Wait for streaming completion.
    const deadline = Date.now() + timeoutMs;
    let lastText = '';
    let stableTicks = 0;

    while (Date.now() < deadline) {
      await ensureLoggedInOrRevealCdp(cdp, launchedInfo.headless);
      const snap = await cdp.evalJson(`(() => {
        const stop = document.querySelector('button[aria-label*="Stop"], button[aria-label*="停止"], button[data-test-id="stop-button"]');
        const isGenerating = !!(stop && stop.offsetParent !== null);
        const nodes = document.querySelectorAll('model-response');
        const target = nodes[nodes.length - 1];
        if (!target) return { isGenerating, text: '' };
        const root = target.querySelector('message-content, .markdown, .model-response-text') || target;
        const toMd = (node) => {
          if (!node) return '';
          if (node.nodeType === 3) return node.nodeValue || '';
          if (node.nodeType !== 1) return '';
          const tag = node.tagName.toLowerCase();
          if (tag === 'button' || node.getAttribute('role') === 'button' || node.classList?.contains('code-block-decoration')) return '';
          if (tag === 'br') return '\\n';
          if (tag === 'hr') return '\\n\\n---\\n\\n';
          if (tag === 'pre') {
            const code = node.querySelector('code');
            const m = (code?.className || '').match(/language-([\\w-]+)/);
            const lang = m ? m[1] : '';
            const raw = (code ? code.textContent : node.textContent || '').replace(/\\n+$/, '');
            return '\\n\\n\`\`\`' + lang + '\\n' + raw + '\\n\`\`\`\\n\\n';
          }
          if (tag === 'code') return '\`' + (node.textContent || '') + '\`';
          if (tag === 'table') {
            const rows = [...node.querySelectorAll('tr')].map((tr) =>
              [...tr.querySelectorAll('th, td')].map((c) => [...c.childNodes].map(toMd).join('').replace(/\\s+/g, ' ').trim().replace(/\\|/g, '\\\\|')),
            );
            if (!rows.length) return '';
            const sep = rows[0].map(() => '---');
            return '\\n\\n' + ['| ' + rows[0].join(' | ') + ' |', '| ' + sep.join(' | ') + ' |', ...rows.slice(1).map((r) => '| ' + r.join(' | ') + ' |')].join('\\n') + '\\n\\n';
          }
          const inner = [...node.childNodes].map(toMd).join('');
          if (/^h[1-6]$/.test(tag)) return '\\n\\n' + '#'.repeat(Number(tag[1])) + ' ' + inner.trim() + '\\n\\n';
          if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
          if (tag === 'li') return inner.trim() ? '- ' + inner.trim().replace(/\\n+/g, '\\n  ') + '\\n' : '';
          if (tag === 'ul' || tag === 'ol') return '\\n\\n' + inner.trim() + '\\n\\n';
          if (tag === 'p') return inner.trim() ? inner.trim() + '\\n\\n' : '';
          return inner;
        };
        const md = toMd(root).replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
        return { isGenerating, text: md || (root.textContent || '').trim() };
      })()`);

      if (!snap.isGenerating && snap.text.length > 0 && snap.text === lastText) {
        stableTicks += 1;
        if (stableTicks >= 3) break;
      } else {
        stableTicks = 0;
      }
      lastText = snap.text;
      await sleep(500);
    }

    if (!lastText) {
      throw new Error('Timed out waiting for Gemini Web response text.');
    }
    if (isCannedRefusal(lastText)) {
      throw new Error(
        `Gemini Web (${modeInfo?.activeModel || resolved.targetModel}) returned a generic refusal/throttle fallback ("${lastText}"). Retry with model: "fast" or fall back locally.`,
      );
    }

    const header = resolved.note
      ? `[gemini-web: ${modeInfo?.activeModel || resolved.targetModel} | ${resolved.note}]\n\n`
      : '';
    return `${header}${lastText}`;
  } finally {
    cdp.close();
  }
}

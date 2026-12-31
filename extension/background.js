const DEFAULT_PORT = 19223;
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const ALARM_NAME = 'gemini-bridge-keepalive';

let ws = null;
let connectingPromise = null;
let connected = false;
let bridgeTabId = null;
let cachedProfile = null;
let paused = false;
let busy = false;
let activeJob = null;
let askTail = Promise.resolve();
const jobs = new Map();


async function loadState() {
  const data = await chrome.storage.local.get(['paused', 'bridgePort', 'cachedProfile']);
  paused = Boolean(data.paused);
  cachedProfile = data.cachedProfile || null;
  return {
    port: Number(data.bridgePort || DEFAULT_PORT),
    paused,
    cachedProfile,
  };
}

function getIslandState() {
  return {
    type: 'ISLAND_STATE',
    connected,
    paused,
    busy,
    profile: cachedProfile,
  };
}

async function broadcastIslandState() {
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
  const state = getIslandState();
  for (const tab of tabs) {
    if (tab.id != null) {
      chrome.tabs.sendMessage(tab.id, state).catch(() => {});
    }
  }
}

function sendOnSocket(sock, obj) {
  if (sock && sock.readyState === WebSocket.OPEN) {
    sock.send(JSON.stringify(obj));
  }
}

function sendWs(obj) {
  sendOnSocket(ws, obj);
}

function connectHub() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(true);
  }
  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    const { port } = await loadState();

    // Double-check after async storage read.
    if (ws && ws.readyState === WebSocket.OPEN) {
      return true;
    }

    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ext`);
    } catch {
      connected = false;
      await broadcastIslandState();
      return false;
    }

    ws = sock;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      const timeout = setTimeout(() => finish(false), 3000);

      sock.addEventListener('open', async () => {
        clearTimeout(timeout);
        if (ws !== sock) {
          sock.close(1000);
          finish(false);
          return;
        }
        connected = true;
        sendOnSocket(sock, {
          type: 'hello',
          version: chrome.runtime.getManifest().version,
          paused,
        });
        await broadcastIslandState();
        finish(true);
      });

      sock.addEventListener('message', async (evt) => {
        if (ws !== sock) return;
        let msg;
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          sendOnSocket(sock, { type: 'pong', ts: Date.now() });
          return;
        }

        if (msg.type === 'profile_sync') {
          cachedProfile = msg.profile || null;
          await chrome.storage.local.set({ cachedProfile });
          await broadcastIslandState();
          return;
        }

        if (msg.type === 'request' && msg.id) {
          const requestJobId = msg.jobId || msg.payload?.jobId;
          if (msg.action === 'cancel') {
            const cancelResult = await cancelActiveJob(requestJobId, new Error('Gemini job canceled.'));
            sendOnSocket(sock, { type: 'response', id: msg.id, ok: true, result: cancelResult });
            return;
          }
          try {
            const result = await handleHubRequest(msg.action, msg.payload || {}, requestJobId);
            sendOnSocket(sock, { type: 'response', id: msg.id, ok: true, result });
          } catch (err) {
            sendOnSocket(sock, {
              type: 'response',
              id: msg.id,
              ok: false,
              error: err?.message || String(err),
            });
          }
        }
      });

      sock.addEventListener('close', async () => {
        clearTimeout(timeout);
        if (ws === sock) {
          for (const job of jobs.values()) {
            job.controller.abort(new Error('Gemini bridge disconnected.'));
            if (activeJob?.jobId === job.jobId && bridgeTabId != null) {
              void sendTabMessageWithRetry(bridgeTabId, {
                type: 'ASK_CANCEL',
                jobId: job.jobId,
                leaseId: activeJob.leaseId,
              }, 1).catch(() => {});
            }
          }
          connected = false;
          busy = false;
          ws = null;
          await broadcastIslandState();
        }
        finish(false);
      });

      sock.addEventListener('error', () => {
        // Close listener handles state reset.
      });
    });
  })().finally(() => {
    connectingPromise = null;
  });

  return connectingPromise;
}

function waitForTabReady(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        finish();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    // Also poll tab status & content script readiness so lingering analytics never stall us.
    const poller = setInterval(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.status === 'complete') {
        finish();
        return;
      }
      const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING' }).catch(() => null);
      if (pong?.ok) finish();
    }, 500);
  });
}

async function sendTabMessageWithRetry(tabId, message, retries = 10, signal) {
  let lastErr;
  let reloaded = false;
  for (let i = 0; i < retries; i += 1) {
    if (signal?.aborted) throw signal.reason || new Error('Gemini job canceled.');
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      lastErr = err;
      const errMsg = err?.message || String(err);
      // If an existing Gemini tab had its content script orphaned after an extension reload, auto-reload once.
      if (!reloaded && /Receiving end does not exist/i.test(errMsg) && i >= 1) {
        reloaded = true;
        await chrome.tabs.reload(tabId).catch(() => {});
        await waitForTabReady(tabId, 15000);
        continue;
      }
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason || new Error('Gemini job canceled.'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 400);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  throw lastErr || new Error('Failed to communicate with Gemini tab content script.');
}

let tabCreation = null;

async function getOrCreateGeminiTab({ createIfMissing = true } = {}) {
  if (tabCreation) return tabCreation;
  tabCreation = findOrCreateGeminiTab(createIfMissing);
  try {
    return await tabCreation;
  } finally {
    tabCreation = null;
  }
}

async function findOrCreateGeminiTab(createIfMissing) {
  if (bridgeTabId != null) {
    const existing = await chrome.tabs.get(bridgeTabId).catch(() => null);
    if (existing && existing.url && existing.url.startsWith('https://gemini.google.com')) {
      return existing;
    }
    bridgeTabId = null;
  }

  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  if (tabs.length > 0) {
    // Prefer a non-active background tab so we never disturb the tab the user is reading.
    const chosen = tabs.find((t) => !t.active) || tabs[0];
    bridgeTabId = chosen.id;
    return chosen;
  }

  if (!createIfMissing) return null;

  // Never open a floating popup window; attach an unfocused background tab to an existing normal Chrome window.
  // If Chrome is running in the tray with zero open windows, spawn a minimized window so it never steals focus.
  const normalWindows = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const targetWindow =
    normalWindows.find((w) => w.focused) ||
    normalWindows.find((w) => w.state !== 'minimized') ||
    normalWindows[0];

  let created = null;
  if (targetWindow?.id != null) {
    created = await chrome.tabs.create({
      windowId: targetWindow.id,
      url: GEMINI_APP_URL,
      active: false,
    });
  } else {
    const win = await chrome.windows.create({
      url: GEMINI_APP_URL,
      state: 'minimized',
    });
    created = win?.tabs?.[0] || null;
  }

  if (!created?.id) {
    throw new Error('Failed to create background Gemini tab.');
  }
  bridgeTabId = created.id;
  await waitForTabReady(created.id, 15000);
  return created;
}

async function cancelActiveJob(jobId, reason) {
  const job = jobs.get(jobId);
  if (!job) return { canceled: false };
  const error = reason || new Error('Gemini job canceled.');
  job.controller.abort(error);
  if (activeJob?.jobId === jobId && bridgeTabId != null) {
    await sendTabMessageWithRetry(bridgeTabId, { type: 'ASK_CANCEL', jobId, leaseId: activeJob.leaseId }, 1).catch(() => {});
  }
  return { canceled: true, jobId, status: job.status };
}

async function handleHubRequest(action, payload, requestJobId, requestSignal) {
  await loadState();

  if (action === 'status') {
    const tab = await getOrCreateGeminiTab({ createIfMissing: false });
    if (!tab) {
      return { geminiTabOpen: false, paused };
    }
    const res = await sendTabMessageWithRetry(tab.id, {
      type: 'STATUS',
      refreshTier: Boolean(payload.refreshTier),
    });
    return { ...res, geminiTabOpen: true, paused };
  }

  if (action === 'cancel') {
    return cancelActiveJob(requestJobId || payload.jobId, requestSignal?.reason);
  }

  if (action === 'ask') {
    if (paused) {
      throw new Error('Takeover is currently paused via the Gemini Web in-page control island.');
    }

    const jobId = requestJobId || `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (jobs.has(jobId)) return jobs.get(jobId).promise;
    if (jobs.size >= 8) throw new Error('Gemini job queue is full.');
    const job = { jobId, payload, requestSignal, status: 'queued', promise: null, controller: new AbortController() };
    if (requestSignal?.aborted) job.controller.abort(requestSignal.reason);
    else requestSignal?.addEventListener('abort', () => job.controller.abort(requestSignal.reason), { once: true });
    const promise = askTail.then(() => runAsk(job), () => runAsk(job));
    job.promise = promise;
    jobs.set(jobId, job);
    askTail = promise.catch(() => {});
    return promise;
  }

  throw new Error(`Unknown extension action: ${action}`);
}

async function runAsk(job) {
    const { jobId, payload, controller } = job;
    const leaseId = `lease_${Date.now()}_${jobId}`;
    try {
      if (controller.signal.aborted) throw controller.signal.reason || new Error('Gemini job canceled.');
      if (paused) throw new Error('Takeover is currently paused via the Gemini Web in-page control island.');
      activeJob = { jobId, leaseId, controller };
      job.status = 'running';
      busy = true;
      await broadcastIslandState();
      const tab = await getOrCreateGeminiTab({ createIfMissing: true });
      if (controller.signal.aborted) throw controller.signal.reason || new Error('Gemini job canceled.');
      const startRes = await sendTabMessageWithRetry(tab.id, {
        type: 'ASK_START',
        jobId,
        leaseId,
        leaseMs: 30000,
        payload,
      }, 10, controller.signal);
      if (!startRes?.accepted) {
        throw new Error(startRes?.error || 'Gemini tab rejected ASK_START.');
      }

      const timeoutMs = Number(payload.timeoutMs || 120000);
      const deadline = Date.now() + timeoutMs + 15000;
      let lastDebug = null;

      while (Date.now() < deadline) {
        if (controller.signal.aborted) throw controller.signal.reason || new Error('Gemini job canceled.');
        sendWs({ type: 'job_heartbeat', jobId, leaseId, ts: Date.now() });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 600);
          controller.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(controller.signal.reason || new Error('Gemini job canceled.'));
          }, { once: true });
        });
        const poll = await sendTabMessageWithRetry(
          tab.id,
          { type: 'ASK_POLL', jobId, leaseId },
          3,
          controller.signal,
        ).catch((err) => ({ status: 'error', error: err?.message || String(err) }));

        if (poll?.debug) lastDebug = poll.debug;
        if (poll?.status === 'done') {
          return poll.result;
        }
        if (poll?.status === 'canceled') {
          throw new Error(poll.error || 'Gemini job canceled.');
        }
        if (poll?.status === 'error') {
          throw new Error(poll.error || 'Gemini tab execution failed.');
        }
      }

      throw new Error(
        `Timed out polling Gemini tab (${JSON.stringify(lastDebug || {})}).`,
      );
    } finally {
      if (activeJob?.jobId === jobId) activeJob = null;
      busy = Boolean(activeJob);
      if (jobs.get(jobId) === job) jobs.delete(jobId);
      await broadcastIslandState();
    }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'SW_SLEEP') {
    const ms = Math.min(Math.max(Number(msg.ms) || 100, 10), 10000);
    setTimeout(() => sendResponse({ ok: true }), ms);
    return true;
  }

  (async () => {
    if (msg.type === 'GET_ISLAND_STATE') {
      await loadState();
      if (!connected) {
        await connectHub();
      }
      sendResponse(getIslandState());
      return;
    }

    if (msg.type === 'TOGGLE_PAUSE') {
      paused = !paused;
      await chrome.storage.local.set({ paused });
      sendWs({ type: 'state_update', paused });
      await broadcastIslandState();
      sendResponse(getIslandState());
      return;
    }

    if (msg.type === 'REPORT_CATALOG') {
      if (msg.detectedCatalog) {
        sendWs({
          type: 'state_update',
          detectedCatalog: msg.detectedCatalog,
          currentModel: msg.currentModel || null,
        });
      }
      sendResponse({ ok: true });
      return;
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    connectHub();
  }
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
connectHub();

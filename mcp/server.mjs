import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { cdpAskGemini, cdpGetStatus } from './cdp-fallback.mjs';
import {
  TIER_PROFILE_PATH,
  getOrCreateBridgeToken,
  isCannedRefusal,
  loadTierProfile,
  markLoggedIn,
  resolveModelAndThinking,
  saveTierProfile,
} from './tier-store.mjs';
import { acceptWebSocketUpgrade } from './ws-server.mjs';
import { JobScheduler } from './swarm-scheduler.mjs';

const SERVER_NAME = process.env.GEMINI_MCP_SERVER_NAME || 'gwo';
const SERVER_VERSION = '1.0.2';
const BRIDGE_PORT = Number(process.env.GEMINI_BRIDGE_PORT || 19223);
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_TOKEN = getOrCreateBridgeToken();

const TOOLS = [
  {
    name: 'get_gemini_web_status',
    description:
      'Check Chrome extension / CDP bridge connectivity and the one-time persisted Gemini subscription tier profile (pass refreshTier: true only after changing plans).',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        autoLaunch: {
          type: 'boolean',
          default: false,
          description: 'Auto-launch CDP Chrome fallback if neither extension nor CDP is running',
        },
        refreshTier: {
          type: 'boolean',
          default: false,
          description: 'Re-detect Ultra/Pro/Free tier from Gemini Web and persist tier-profile.json',
        },
      },
    },
  },
  {
    name: 'ask_gemini_web',
    description:
      'Offload heavy read-only reasoning, architecture design, technical comparison, long-text summarization, or code review to Gemini Web (prefers the connected Chrome MV3 extension via a silent background tab; falls back to raw CDP if extension is not loaded).',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Self-contained context and question for Gemini Web',
        },
        model: {
          type: 'string',
          enum: ['best', 'balanced', 'fast', 'auto', 'hydrogen', 'neon', 'carbon'],
          default: 'best',
          description: 'Target model or tier alias resolved from tier-profile.json',
        },
        thinkingLevel: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Gemini Web thinking level: low / medium / high',
        },
        newChat: {
          type: 'boolean',
          default: false,
          description: 'Start a fresh Gemini Web thread to isolate unrelated topics',
        },
        saveToFile: {
          type: 'string',
          description:
            'Optional absolute file path to write the raw Markdown response directly to disk, returning only a short confirmation + preview to minimize local Antigravity output tokens',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 10000,
          maximum: 600000,
          default: 180000,
          description: 'Maximum milliseconds to wait for Gemini Web to finish streaming',
        },
      },
    },
  },
];

// ============================================================================
// Leader / Follower Bridge Hub (127.0.0.1:19223)
// ============================================================================
let isLeader = false;
let extSocket = null;
let extMeta = { version: null, paused: false, tabUrl: null, currentModel: null };
let reqSeq = 0;
const pendingExtCalls = new Map();
const jobScheduler = new JobScheduler();
const bridgeGeneration = new WeakMap();

function callExtension(action, payload = {}, timeoutMs = 190000, signal, jobId, owner = extSocket) {
  if (!owner || owner.closed) return Promise.reject(new Error('Chrome extension is not connected.'));
  const generation = bridgeGeneration.get(owner);
  const id = `ext_${Date.now()}_${++reqSeq}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (method, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      pendingExtCalls.delete(id);
      method(value);
    };
    const abort = () => {
      if (!owner.closed) {
        owner.sendText(JSON.stringify({ type: 'request', id: `cancel_${id}`, action: 'cancel', jobId, payload: { jobId } }));
      }
      finish(reject, signal?.reason || new Error('Gemini job canceled.'));
    };
    const timer = setTimeout(() => abort(), timeoutMs);
    pendingExtCalls.set(id, { owner, generation, resolve: (value) => finish(resolve, value), reject: (error) => finish(reject, error) });
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    if (!settled) owner.sendText(JSON.stringify({ type: 'request', id, action, payload, jobId }));
  });
}

function pushProfileToExtension(profile) {
  if (!extSocket || extSocket.closed) return;
  extSocket.sendText(
    JSON.stringify({
      type: 'profile_sync',
      profile: profile || loadTierProfile(),
      serverVersion: SERVER_VERSION,
    }),
  );
}

async function handleExtensionStatus({ refreshTier = false } = {}) {
  const res = await callExtension('status', { refreshTier }, 25000);
  let profile = loadTierProfile();
  let freshlyDetected = false;
  let prunedPluginDocs = false;

  if (res.detectedCatalog && (refreshTier || !profile)) {
    const saved = saveTierProfile(
      res.detectedCatalog.tier,
      res.detectedCatalog.unlockedModels || [],
      res.detectedCatalog.lockedModels || [],
    );
    profile = saved.profile;
    freshlyDetected = true;
    prunedPluginDocs = saved.prunedPluginDocs;
    pushProfileToExtension(profile);
  }
  if (res.inputReady) markLoggedIn();

  return {
    transport: 'extension',
    extensionConnected: true,
    extensionVersion: extMeta.version,
    paused: Boolean(res.paused ?? extMeta.paused),
    geminiTabOpen: Boolean(res.geminiTabOpen),
    url: res.url || null,
    title: res.title || null,
    inputReady: Boolean(res.inputReady),
    currentModel: res.currentModel || null,
    responseCount: typeof res.responseCount === 'number' ? res.responseCount : undefined,
    responseSelector: res.responseSelector || undefined,
    domProbe: res.domProbe || undefined,
    tierProfilePath: TIER_PROFILE_PATH,
    freshlyDetected,
    prunedPluginDocs,
    profile,
  };
}

async function handleExtensionAsk({ prompt, model = 'best', thinkingLevel, newChat = false, timeoutMs = 120000 }, signal, jobId, transport = extSocket) {
  let profile = loadTierProfile();
  if (!profile) {
    try {
      const res = await callExtension('status', { refreshTier: true }, 25000, signal, jobId, transport);
      if (res.detectedCatalog) {
        profile = {
          tier: res.detectedCatalog.tier,
          unlockedModels: res.detectedCatalog.unlockedModels || [],
          lockedModels: res.detectedCatalog.lockedModels || [],
        };
      }
    } catch {
      if (signal?.aborted) throw signal.reason;
    }
    profile ||= loadTierProfile();
  }

  const resolved = resolveModelAndThinking(model, thinkingLevel, profile);
  const res = await callExtension(
    'ask',
    {
      prompt,
      targetModel: resolved.targetModel,
      thinkingLevel: resolved.thinkingLevel,
      newChat,
      timeoutMs,
      tierLabel: profile?.tier ? profile.tier.toUpperCase() : 'AUTO',
    },
    timeoutMs + 25000,
    signal,
    jobId,
    transport,
  );

  if (res.detectedCatalog && !loadTierProfile()) {
    const saved = saveTierProfile(
      res.detectedCatalog.tier,
      res.detectedCatalog.unlockedModels || [],
      res.detectedCatalog.lockedModels || [],
    );
    pushProfileToExtension(saved.profile);
  }

  const answer = (res.text || '').trim();
  if (!answer) {
    throw new Error('Gemini Web returned empty output via extension.');
  }
  if (isCannedRefusal(answer)) {
    throw new Error(
      `Gemini Web (${res.activeModel || resolved.targetModel}) returned a generic refusal/throttle fallback ("${answer}"). Retry with model: "fast" or fall back locally.`,
    );
  }

  const header = resolved.note
    ? `[gemini-web: ${res.activeModel || resolved.targetModel} | ${resolved.note}]\n\n`
    : '';
  return `${header}${answer}`;
}

function stripGeminiDisclaimer(text) {
  return String(text)
    .replace(
      /\s*(Gemini\s*是一款\s*AI\s*工具[^\n]*|Gemini\s*(?:can make mistakes|is AI and can make mistakes)[^\n]*|Gemini\s*可能会犯错[^\n]*)\s*$/i,
      '',
    )
    .trim();
}

async function executeLocally(toolName, args = {}) {
  const hasExt = Boolean(extSocket && !extSocket.closed);

  if (toolName === 'get_gemini_web_status') {
    if (hasExt) {
      const data = await handleExtensionStatus({ refreshTier: Boolean(args.refreshTier) });
      return JSON.stringify(data, null, 2);
    }
    const cdpData = await cdpGetStatus({
      autoLaunch: Boolean(args.autoLaunch),
      refreshTier: Boolean(args.refreshTier),
    }).catch((err) => ({
      transport: 'none',
      extensionConnected: false,
      cdpReachable: false,
      bridgePort: BRIDGE_PORT,
      tierProfilePath: TIER_PROFILE_PATH,
      profile: loadTierProfile(),
      hint: `Chrome MV3 extension is not connected to ws://${BRIDGE_HOST}:${BRIDGE_PORT}/ext, and CDP fallback is unavailable (${err.message}). Load the extension/ folder in chrome://extensions or launch Chrome with --remote-debugging-port=9222.`,
    }));
    return JSON.stringify(cdpData, null, 2);
  }

  if (toolName === 'ask_gemini_web') {
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    if (!prompt.trim()) throw new Error('Missing required parameter: prompt');
    const timeoutMs = Number(args.timeoutMs || 120000);
    const params = {
      prompt,
      model: args.model || 'best',
      thinkingLevel: args.thinkingLevel,
      newChat: Boolean(args.newChat),
      timeoutMs: Math.min(Math.max(timeoutMs, 10000), 600000),
    };

    const rawText = await jobScheduler.enqueue(
      `job_${Date.now()}_${++reqSeq}`,
      ({ signal, id }) => {
        const transport = extSocket && !extSocket.closed ? extSocket : null;
        return transport
          ? handleExtensionAsk(params, signal, id, transport)
          : cdpAskGemini(params);
      },
      params.timeoutMs,
      Date.now() + params.timeoutMs,
    );
    const resultText = stripGeminiDisclaimer(rawText);

    if (typeof args.saveToFile === 'string' && args.saveToFile.trim()) {
      const outPath = path.resolve(args.saveToFile.trim());
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, resultText, 'utf8');
      const preview = resultText.replace(/\s+/g, ' ').slice(0, 180);
      return `Saved Gemini Web response (${resultText.length} chars) directly to: ${outPath}\nPreview: ${preview}${resultText.length > 180 ? '...' : ''}`;
    }

    return resultText;
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

async function forwardToLeader(toolName, args) {
  const res = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-token': BRIDGE_TOKEN,
    },
    body: JSON.stringify({ toolName, args }),
    signal: AbortSignal.timeout(Number(args?.timeoutMs || 120000) + 30000),
  });
  const body = await res.json();
  if (!res.ok || body.isError) {
    throw new Error(body.error || `Hub RPC error (${res.status})`);
  }
  return body.text;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function startHubServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            server: SERVER_NAME,
            version: SERVER_VERSION,
            extensionConnected: Boolean(extSocket && !extSocket.closed),
            paused: extMeta.paused,
            profile: loadTierProfile(),
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/rpc') {
        if (req.headers['x-bridge-token'] !== BRIDGE_TOKEN) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ isError: true, error: 'Invalid bridge token' }));
          return;
        }
        try {
          const { toolName, args } = await readJsonBody(req);
          const text = await executeLocally(toolName, args || {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ isError: false, text }));
        } catch (err) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ isError: true, error: err.message }));
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
      const origin = String(req.headers.origin || '');
      const hasValidOrigin =
        origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
      const hasValidToken =
        req.headers['x-bridge-token'] === BRIDGE_TOKEN || url.searchParams.get('token') === BRIDGE_TOKEN;

      if (url.pathname !== '/ext' || (!hasValidOrigin && !hasValidToken)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const ws = acceptWebSocketUpgrade(req, socket, head);
      if (!ws) return;

      const previousSocket = extSocket;
      bridgeGeneration.set(ws, (previousSocket ? bridgeGeneration.get(previousSocket) || 0 : 0) + 1);
      extSocket = ws;
      if (previousSocket && !previousSocket.closed) previousSocket.close(1000);
      for (const [id, entry] of pendingExtCalls) {
        if (entry.owner === previousSocket) entry.reject(new Error('Chrome extension connection was replaced.'));
      }

      ws.on('message', (raw) => {
        if (extSocket !== ws) return;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (msg.type === 'pong') {
          return;
        }

        if (msg.type === 'hello') {
          extMeta = {
            version: msg.version || null,
            paused: Boolean(msg.paused),
            tabUrl: msg.tabUrl || null,
            currentModel: msg.currentModel || null,
          };
          pushProfileToExtension(loadTierProfile());
          return;
        }

        if (msg.type === 'state_update') {
          if (typeof msg.paused === 'boolean') extMeta.paused = msg.paused;
          if (msg.currentModel) extMeta.currentModel = msg.currentModel;
          if (msg.detectedCatalog) {
            const saved = saveTierProfile(
              msg.detectedCatalog.tier,
              msg.detectedCatalog.unlockedModels || [],
              msg.detectedCatalog.lockedModels || [],
            );
            pushProfileToExtension(saved.profile);
          }
          return;
        }

        if (msg.type === 'response' && msg.id && pendingExtCalls.has(msg.id)) {
          const entry = pendingExtCalls.get(msg.id);
          if (entry.owner !== ws || entry.generation !== bridgeGeneration.get(ws)) return;
          pendingExtCalls.delete(msg.id);
          if (msg.ok) entry.resolve(msg.result || {});
          else entry.reject(new Error(msg.error || 'Extension command failed'));
        }
      });

      ws.on('close', () => {
        if (extSocket === ws) extSocket = null;
        for (const [id, entry] of pendingExtCalls) {
          if (entry.owner === ws && entry.generation === bridgeGeneration.get(ws)) {
            entry.reject(new Error('Chrome extension disconnected mid-request.'));
          }
        }
      });

      ws.on('error', () => {
        // Handled on close.
      });
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        isLeader = false;
        resolve(false);
      } else {
        process.stderr.write(`[${SERVER_NAME}] Hub error: ${err.message}\n`);
        isLeader = false;
        resolve(false);
      }
    });

    server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
      isLeader = true;
      // Send a JSON text ping every 20s so Chrome MV3 Service Worker idle timer resets cleanly.
      const keepalive = setInterval(() => {
        if (extSocket && !extSocket.closed) {
          extSocket.sendText(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 20000);
      keepalive.unref();
      resolve(true);
    });
  });
}

// ============================================================================
// Zero-Dependency MCP Stdio JSON-RPC 2.0 Transport
// ============================================================================
function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const text = isLeader
          ? await executeLocally(toolName, toolArgs)
          : await forwardToLeader(toolName, toolArgs);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: String(text) }] },
        });
      } catch (err) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Gemini Web offload failed: ${err.message}` }],
          },
        });
      }
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' },
    });
  }
}

await startHubServer();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    handleRpcMessage(parsed);
  } catch (err) {
    process.stderr.write(`[${SERVER_NAME}] Invalid JSON-RPC line: ${err.message}\n`);
  }
});

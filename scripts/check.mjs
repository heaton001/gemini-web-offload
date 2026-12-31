import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { pruneInstalledPluginDocs, saveTierProfile } from '../mcp/tier-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function step(label) {
  console.log(`\n[CHECK] ${label}`);
}

// 1. Validate JSON files
step('Validating JSON manifests');
for (const rel of ['plugin.json', 'mcp_config.json', 'package.json', 'extension/manifest.json']) {
  const full = path.join(ROOT, rel);
  JSON.parse(fs.readFileSync(full, 'utf8'));
  console.log(`  OK: ${rel}`);
}

// 2. Syntax check all JS/MJS files
step('Syntax checking JS/MJS sources');
for (const rel of [
  'mcp/server.mjs',
  'mcp/ws-server.mjs',
  'mcp/tier-store.mjs',
  'mcp/cdp-fallback.mjs',
  'extension/background.js',
  'extension/content.js',
  'scripts/check.mjs',
]) {
  const res = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `Syntax check failed for ${rel}: ${res.stderr}`);
  console.log(`  OK: ${rel}`);
}

// 3. Test isolated rule pruning for Ultra / Pro / Free
step('Testing single-tier plugin rule pruning');
const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-offload-check-'));
try {
  const fakePluginRoot = path.join(tempBase, 'plugins', 'gemini-web-offload');
  fs.mkdirSync(path.join(fakePluginRoot, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(fakePluginRoot, 'skills', 'gemini-web-offload'), { recursive: true });
  fs.writeFileSync(path.join(fakePluginRoot, 'rules', 'AGENTS.md'), '# placeholder', 'utf8');
  fs.writeFileSync(
    path.join(fakePluginRoot, 'skills', 'gemini-web-offload', 'SKILL.md'),
    '# placeholder',
    'utf8',
  );

  const pruned = pruneInstalledPluginDocs('ultra', fakePluginRoot);
  assert.equal(pruned, true, 'Expected plugin docs under .../plugins/... to be pruned');
  const ultraRules = fs.readFileSync(path.join(fakePluginRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(ultraRules, /model: "carbon"/, 'Ultra rules must lock in carbon');
  assert.doesNotMatch(ultraRules, /Free/, 'Ultra rules must not keep Free branches');
  console.log('  OK: Ultra rule pruning locked in 4 Carbon & removed other tiers');

  // Ensure non-plugin source directory is NOT pruned by default
  const fakeRepoRoot = path.join(tempBase, 'scratch', 'gemini-web-offload');
  fs.mkdirSync(path.join(fakeRepoRoot, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepoRoot, 'rules', 'AGENTS.md'), '# original template', 'utf8');
  const prunedRepo = pruneInstalledPluginDocs('pro', fakeRepoRoot);
  assert.equal(prunedRepo, false, 'Source repo outside plugins/ should not be auto-pruned');
  console.log('  OK: Source repo template protected from accidental overwrite');

  // 4. Test Leader + Follower MCP Hub + Mock MV3 Extension over RFC6455 WebSocket
  step('Testing zero-dep MCP Leader/Follower Hub + MV3 Extension WebSocket protocol');
  const testPort = 29223;
  const testProfileDir = path.join(tempBase, 'profile');
  fs.mkdirSync(testProfileDir, { recursive: true });

  const spawnMcp = () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      env: {
        ...process.env,
        GEMINI_BRIDGE_PORT: String(testPort),
        GEMINI_CHROME_PROFILE: testProfileDir,
        GEMINI_PRUNE_PLUGIN_DOCS: 'false',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const pending = new Map();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });
    let seq = 0;
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => reject(new Error(`MCP RPC timeout: ${method}`)), 10000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    return { child, rpc };
  };

  const leader = spawnMcp();
  const follower = spawnMcp();

  try {
    const init1 = await leader.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'check', version: '1.0' },
    });
    assert.equal(init1.result.serverInfo.version, '1.0.2');

    const toolsRes = await leader.rpc('tools/list');
    assert.equal(toolsRes.result.tools.length, 2);
    console.log('  OK: Leader MCP initialize + tools/list');

    // Wait briefly for follower to detect EADDRINUSE and switch to follower mode
    await new Promise((r) => setTimeout(r, 300));
    const init2 = await follower.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'check-follower', version: '1.0' },
    });
    assert.equal(init2.result.serverInfo.version, '1.0.2');

    const token = fs.readFileSync(path.join(testProfileDir, 'bridge-token'), 'utf8').trim();
    assert.ok(token.length >= 32, 'Bridge token should be generated');

    // Verify unauthorized origin without token is rejected
    const badUpgrade = await fetch(`http://127.0.0.1:${testPort}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-token': 'wrong' },
      body: JSON.stringify({ toolName: 'get_gemini_web_status', args: {} }),
    });
    assert.equal(badUpgrade.status, 403, 'Invalid bridge token must be rejected with 403');
    console.log('  OK: Invalid bridge token rejected (403)');

    // Connect a mock extension WebSocket using the local bridge token
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${testPort}/ext?token=${token}`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.send(JSON.stringify({ type: 'hello', version: '1.0.0', paused: false }));

    const largeReply = 'LARGE_BLOCK_' + 'A'.repeat(70000);
    let cannedNext = false;

    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.type !== 'request') return;

      if (msg.action === 'status') {
        ws.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              geminiTabOpen: true,
              url: 'https://gemini.google.com/app',
              title: 'Google Gemini',
              inputReady: true,
              currentModel: 'Carbon 高',
              paused: false,
              detectedCatalog: {
                tier: 'ultra',
                unlockedModels: ['auto', 'hydrogen', 'neon', 'carbon'],
                lockedModels: [],
              },
            },
          }),
        );
      } else if (msg.action === 'ask') {
        if (cannedNext) {
          cannedNext = false;
          ws.send(
            JSON.stringify({
              type: 'response',
              id: msg.id,
              ok: true,
              result: {
                text: '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
                activeModel: 'Carbon 高',
              },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              text: `${msg.payload.targetModel}:${msg.payload.thinkingLevel}:${largeReply}`,
              activeModel: 'Carbon 高',
            },
          }),
        );
      }
    });

    await new Promise((r) => setTimeout(r, 150));

    // Call status via FOLLOWER to verify multi-session forwarding + Ultra one-time persistence!
    const statusCall = await follower.rpc('tools/call', {
      name: 'get_gemini_web_status',
      arguments: { refreshTier: true },
    });
    assert.ok(!statusCall.result.isError, `Status call failed: ${JSON.stringify(statusCall)}`);
    const statusPayload = JSON.parse(statusCall.result.content[0].text);
    assert.equal(statusPayload.transport, 'extension');
    assert.equal(statusPayload.profile.tier, 'ultra');
    assert.equal(statusPayload.profile.routes.best, 'carbon');
    console.log('  OK: Follower → Leader → Extension status + Ultra tier persisted');

    // Call ask with large >70KB WebSocket frame + saveToFile via FOLLOWER
    const savedMdPath = path.join(tempBase, 'out', 'report.md');
    const askCall = await follower.rpc('tools/call', {
      name: 'ask_gemini_web',
      arguments: {
        prompt: 'Design a distributed lock',
        model: 'best',
        thinkingLevel: 'high',
        saveToFile: savedMdPath,
      },
    });
    assert.ok(!askCall.result.isError);
    assert.match(askCall.result.content[0].text, /Saved Gemini Web response/);
    assert.ok(askCall.result.content[0].text.length < 500, 'saveToFile should return compact summary');
    const diskText = fs.readFileSync(savedMdPath, 'utf8');
    assert.ok(diskText.startsWith('carbon:high:LARGE_BLOCK_'));
    assert.ok(diskText.length > 70000);
    console.log('  OK: Large >70KB RFC6455 frame + Ultra best→carbon + saveToFile direct disk write verified');

    // Verify canned refusal triggers fallback error cleanly
    cannedNext = true;
    const refusalCall = await leader.rpc('tools/call', {
      name: 'ask_gemini_web',
      arguments: { prompt: 'Test refusal handling', model: 'best' },
    });
    assert.equal(refusalCall.result.isError, true, 'Canned refusal must return isError: true');
    assert.match(refusalCall.result.content[0].text, /generic refusal\/throttle fallback/);
    console.log('  OK: Canned refusal detection returns clean fallback error');

    ws.close();
  } finally {
    leader.child.kill();
    follower.child.kill();
  }
} finally {
  fs.rmSync(tempBase, { recursive: true, force: true });
}

console.log('\nALL CHECKS PASSED (0 external npm dependencies)!');

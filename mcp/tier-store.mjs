import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');

export function getDefaultProfileDir() {
  if (process.env.GEMINI_CHROME_PROFILE) return process.env.GEMINI_CHROME_PROFILE;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || os.homedir(), 'ChromeGeminiBridge');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'ChromeGeminiBridge');
  }
  return path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'ChromeGeminiBridge',
  );
}

export const USER_DATA_DIR = getDefaultProfileDir();
export const LOGIN_MARKER = path.join(USER_DATA_DIR, '.gemini_logged_in');
export const TIER_PROFILE_PATH = path.join(USER_DATA_DIR, 'tier-profile.json');
export const BRIDGE_TOKEN_PATH = path.join(USER_DATA_DIR, 'bridge-token');

export const TIER_PRESETS = {
  ultra: {
    heavy: { model: 'carbon', thinkingLevel: 'high', label: '4 Carbon (High)' },
    moderate: { model: 'neon', thinkingLevel: 'medium', label: '4 Neon (Medium)' },
    fast: { model: 'hydrogen', thinkingLevel: 'low', label: '4 Hydrogen (Low)' },
  },
  pro: {
    heavy: { model: 'neon', thinkingLevel: 'high', label: '4 Neon (High)' },
    moderate: { model: 'neon', thinkingLevel: 'medium', label: '4 Neon (Medium)' },
    fast: { model: 'hydrogen', thinkingLevel: 'low', label: '4 Hydrogen (Low)' },
  },
  free: {
    heavy: { model: 'hydrogen', thinkingLevel: 'medium', label: '4 Hydrogen (Medium)' },
    moderate: { model: 'hydrogen', thinkingLevel: 'low', label: '4 Hydrogen (Low)' },
    fast: { model: 'hydrogen', thinkingLevel: 'low', label: '4 Hydrogen (Low)' },
  },
};

const CANNED_REFUSAL_PATTERNS = [
  /^(请恕我爱莫能助|我无法提供这方面的帮助|我只是一个语言模型|由于程序代码的局限)/,
  /^(I'?m just a language model|I'?m a text-based AI|As an AI language model,? I (can'?t|cannot|am unable))/i,
];

export function isCannedRefusal(text) {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.length > 100) return false;
  return CANNED_REFUSAL_PATTERNS.some((re) => re.test(trimmed));
}

export function getOrCreateBridgeToken() {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  if (fs.existsSync(BRIDGE_TOKEN_PATH)) {
    const existing = fs.readFileSync(BRIDGE_TOKEN_PATH, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(BRIDGE_TOKEN_PATH, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

export function markLoggedIn() {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  if (!fs.existsSync(LOGIN_MARKER)) {
    fs.writeFileSync(LOGIN_MARKER, new Date().toISOString(), 'utf8');
  }
}

export function clearAuthMarkers() {
  if (fs.existsSync(LOGIN_MARKER)) fs.unlinkSync(LOGIN_MARKER);
  if (fs.existsSync(TIER_PROFILE_PATH)) fs.unlinkSync(TIER_PROFILE_PATH);
}

export function loadTierProfile() {
  if (!fs.existsSync(TIER_PROFILE_PATH)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(TIER_PROFILE_PATH, 'utf8'));
    if (parsed && parsed.tier && parsed.routes) return parsed;
  } catch {
    // Regenerated on next detection.
  }
  return null;
}

export function renderSingleTierRules(tier) {
  const preset = TIER_PRESETS[tier] || TIER_PRESETS.free;
  const tierLabel = tier.toUpperCase();
  return `# Gemini Web Offload Auto-Routing (${tierLabel} Profile)

Automatically classify every non-trivial request into one of three modes before acting:

1. **Local-Only (Do NOT offload)**:
   - Simple 1–2 step lookups, quick edits, shell/build/test execution, file search, or anything containing secrets/credentials/keys.
2. **Web-Offload (Pure Read-Only Thinking)**:
   - Architecture design, technical comparisons, complex root-cause reasoning, brainstorming, long-text summarization, or read-only code review.
   - Gather only the minimal necessary local context (key snippets/errors/constraints, never raw whole repos), then call \`ask_gemini_web\` directly (do not pre-call \`get_gemini_web_status\`; it automatically uses the connected Chrome extension or CDP bridge).
3. **Hybrid (Web Brain + Local Hands)**:
   - Multi-file refactors or complex new features: inspect key interfaces locally → send a concise brief to \`ask_gemini_web\` for the implementation plan & edge-case audit → apply all file edits, builds, and tests locally.

## Web Model & Thinking Level (${tierLabel} — Locked-In)

- Heavy reasoning / architecture / complex root-cause / deep code review / Hybrid planning → \`model: "${preset.heavy.model}"\`, \`thinkingLevel: "${preset.heavy.thinkingLevel}"\` (${preset.heavy.label}).
- Moderate analysis / comparisons / long-text summarization → \`model: "${preset.moderate.model}"\`, \`thinkingLevel: "${preset.moderate.thinkingLevel}"\` (${preset.moderate.label}).
- Fast brainstorming / lightweight drafting → \`model: "${preset.fast.model}"\`, \`thinkingLevel: "${preset.fast.thinkingLevel}"\` (${preset.fast.label}).

## Session Reuse (\`newChat\`)

- Set \`newChat: true\` for a brand-new topic or unrelated project to prevent context pollution.
- Set \`newChat: false\` for follow-ups on the same topic to reuse the active Gemini web thread without resending background context.

## Token Minimization & Delivery

- **No Redundant Rewriting**: \`ask_gemini_web\` already returns clean GFM Markdown (headings, tables, code fences). Present or relay it concisely without rewriting the entire output locally.
- **Direct File Offload (\`saveToFile\`)**: For long-form deliverables (architecture reports, long scripts, full docs) when a target path or workspace exists, pass \`saveToFile\` to \`ask_gemini_web\` so the MCP writes directly to disk, then reply locally with only a brief summary + clickable file link (saves 80%+ local output tokens).
- **Avoid Long-History Bloat**: If the user switches to an unrelated topic inside a very long existing thread, briefly suggest starting a new conversation or running \`/compact\` to stop resending massive unrelated history tokens.

## Zero-Block Fallback

- If \`ask_gemini_web\` fails (paused in page island, expired login, CAPTCHA, short-term model throttling, or bridge offline), note it in one sentence and immediately fall back to local reasoning without blocking the user. Never attempt to bypass login or CAPTCHA.
`;
}

export function renderSingleTierSkill(tier) {
  const preset = TIER_PRESETS[tier] || TIER_PRESETS.free;
  const tierLabel = tier.toUpperCase();
  return `---
name: gemini-web-offload
description: >-
  Offload heavy read-only reasoning, architecture design, technical comparison,
  complex debugging, long-text summarization, or code review to Gemini Web
  (${tierLabel} profile locked in: ${preset.heavy.label}).
---

# Gemini Web Offload Playbook (${tierLabel})

## 1. Task Mode Routing

- **Local-Only**: 1–2 step Q&A, direct code edits, shell commands/tests, file search, or prompts containing credentials/secrets.
- **Web-Offload**: Architecture design, tech-stack comparison, complex root-cause analysis, long-document summarization, read-only code review.
- **Hybrid**: Complex features or multi-file refactors. Inspect key interfaces locally → offload planning & edge-case audit to \`ask_gemini_web\` → execute all edits and verification locally.

## 2. Locked-In Model Routing (${tierLabel})

- Heavy reasoning / architecture / deep review / Hybrid planning → \`model: "${preset.heavy.model}"\`, \`thinkingLevel: "${preset.heavy.thinkingLevel}"\`
- Moderate analysis / comparisons / summarization → \`model: "${preset.moderate.model}"\`, \`thinkingLevel: "${preset.moderate.thinkingLevel}"\`
- Lightweight brainstorming / quick drafts → \`model: "${preset.fast.model}"\`, \`thinkingLevel: "${preset.fast.thinkingLevel}"\`

## 3. Execution, Direct-Save & Session Reuse

1. Call \`ask_gemini_web\` directly without pre-calling \`get_gemini_web_status\`.
2. Pack only the minimal relevant snippets, errors, and constraints.
3. **Preserve Markdown / No Redundant Rewrite**: \`ask_gemini_web\` returns full GFM Markdown (headings, lists, tables, code blocks). Present clean replies as-is or with surgical edits instead of regenerating the entire text locally.
4. **Long-Form Direct Save (\`saveToFile\`)**: When generating long scripts, reports, or specs meant to be saved as a file, pass \`saveToFile: "/abs/path/out.md"\` so the MCP writes directly to disk and returns only a short confirmation + preview (eliminates local Input/Output Token duplication).
5. Use \`newChat: true\` for new topics/projects and \`newChat: false\` for follow-ups on the same design thread.
6. **Long-Thread Hygiene**: When the user switches to an unrelated topic in a long Antigravity session, briefly remind them to start a new chat or run \`/compact\` to avoid repeatedly paying local Input Tokens for stale history.
7. If you later change subscription tiers (e.g., Pro → Ultra), click "重检等级" on the in-page island or call \`get_gemini_web_status({ refreshTier: true })\` once.

## 4. Fallback

- If \`ask_gemini_web\` fails, note it in one sentence and immediately fall back to local reasoning.
`;
}

export function pruneInstalledPluginDocs(tier, rootDir = PLUGIN_ROOT) {
  const forcePrune = process.env.GEMINI_PRUNE_PLUGIN_DOCS === 'true';
  const skipPrune = process.env.GEMINI_PRUNE_PLUGIN_DOCS === 'false';
  const isInstalledPlugin = rootDir.split(path.sep).includes('plugins');

  if (skipPrune || (!isInstalledPlugin && !forcePrune)) {
    return false;
  }

  const rulesPath = path.join(rootDir, 'rules', 'AGENTS.md');
  const skillPath = path.join(rootDir, 'skills', 'gemini-web-offload', 'SKILL.md');
  let pruned = false;

  if (fs.existsSync(rulesPath)) {
    fs.writeFileSync(rulesPath, renderSingleTierRules(tier), 'utf8');
    pruned = true;
  }
  if (fs.existsSync(skillPath)) {
    fs.writeFileSync(skillPath, renderSingleTierSkill(tier), 'utf8');
    pruned = true;
  }
  return pruned;
}

export function saveTierProfile(tier, unlockedModels = [], lockedModels = [], rootDir = PLUGIN_ROOT) {
  const preset = TIER_PRESETS[tier] || TIER_PRESETS.free;
  const profile = {
    tier,
    detectedAt: new Date().toISOString(),
    routes: {
      best: preset.heavy.model,
      balanced: preset.moderate.model,
      fast: preset.fast.model,
    },
    defaultThinking: {
      best: preset.heavy.thinkingLevel,
      balanced: preset.moderate.thinkingLevel,
      fast: preset.fast.thinkingLevel,
    },
    unlockedModels,
    lockedModels,
  };
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  fs.writeFileSync(TIER_PROFILE_PATH, JSON.stringify(profile, null, 2), 'utf8');
  const prunedPluginDocs = pruneInstalledPluginDocs(tier, rootDir);
  return { profile, prunedPluginDocs };
}

export function resolveModelAndThinking(requestedModel, requestedThinking, profile) {
  const baseModel = profile?.routes?.[requestedModel] || requestedModel || profile?.routes?.best || 'neon';
  const thinkingLevel = requestedThinking || profile?.defaultThinking?.[requestedModel] || undefined;

  let targetModel = baseModel;
  let note = '';
  if (
    profile?.lockedModels?.includes(targetModel) ||
    (profile?.unlockedModels?.length && !profile.unlockedModels.includes(targetModel))
  ) {
    const fallback = profile.routes.best;
    note = `Model "${targetModel}" is not unlocked on cached "${profile.tier}" profile; using "${fallback}".`;
    targetModel = fallback;
  }

  return { targetModel, thinkingLevel, note };
}

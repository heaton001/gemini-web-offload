# Gemini Web Offload Auto-Routing & Host Onboarding

## 0. Host-Guided Onboarding (宿主主动指挥新用户)

When the user drops this repository/folder into Antigravity, asks how to install/use it, or when the first tool call reports `extensionConnected: false` (and the user hasn't explicitly opted into CDP-only mode), **actively guide the user step by step instead of dumping raw errors**:

1. **Install / Mount Check**:
   - If the user opened this repo as a workspace and `~/.gemini/config/plugins/gemini-web-offload` does not exist yet, offer to copy/clone it into `~/.gemini/config/plugins/gemini-web-offload` for them, run `node scripts/check.mjs`, and tell them to restart/reload Antigravity (or restart the MCP server under **Extensions / Customizations**).
2. **Chrome / Edge / Brave Extension Loading**:
   - Give the user the exact absolute path to the `extension` folder (e.g., `~/.gemini/config/plugins/gemini-web-offload/extension`).
   - Instruct them in 3 short bullets:
     1) Open `chrome://extensions` (or `edge://extensions`) → turn on **Developer mode**;
     2) Click **Load unpacked** → select that `extension` folder;
     3) Open or refresh `https://gemini.google.com/app` and confirm the green **`Antigravity 外脑 · 就绪`** island appears at the bottom-right corner.
3. **One-Time Tier Lock-In & Smoke Test**:
   - Once the user confirms the green island appeared, immediately call `get_gemini_web_status({ refreshTier: true })` to detect their exact tier (**Ultra / Pro / Free**), persist `tier-profile.json`, and prune plugin rules to their single tier, then run one quick `ask_gemini_web` smoke test and tell them it is ready for automatic daily use.

---

## 1. Three-Mode Auto-Routing

Automatically classify every non-trivial request into one of three modes before acting:

1. **Local-Only (Do NOT offload)**:
   - Simple 1–2 step lookups, quick edits, shell/build/test execution, file search, or anything containing secrets/credentials/keys.
2. **Web-Offload (Pure Read-Only Thinking)**:
   - Architecture design, technical comparisons, complex root-cause reasoning, brainstorming, long-text summarization, or read-only code review.
   - Gather only the minimal necessary local context (key snippets/errors/constraints, never raw whole repos), then call `ask_gemini_web` directly (do not pre-call `get_gemini_web_status`; it automatically uses the connected Chrome extension or CDP bridge).
3. **Hybrid (Web Brain + Local Hands)**:
   - Multi-file refactors or complex new features: inspect key interfaces locally → send a concise brief to `ask_gemini_web` for the implementation plan & edge-case audit → apply all file edits, builds, and tests locally.

## 2. Web Model & Thinking Level Selection (Auto Tier-Aware)

Always pass a semantic tier before first detection completes so Ultra, Pro, and Free accounts automatically use their best unlocked model:

- Heavy reasoning / architecture / complex root-cause / deep code review / Hybrid planning → `model: "best"`, `thinkingLevel: "high"` (auto-selects `4 Carbon` on Ultra, `4 Neon` on Pro, or `4 Hydrogen` on Free).
- Moderate analysis / comparisons / long-text summarization → `model: "balanced"`, `thinkingLevel: "medium"` (`4 Neon` on Ultra/Pro, `4 Hydrogen` on Free).
- Fast brainstorming / lightweight drafting → `model: "fast"`, `thinkingLevel: "low"` (`4 Hydrogen`).

## 3. Session Reuse (`newChat`)

- Set `newChat: true` for a brand-new topic or unrelated project to prevent context pollution (handled instantaneously in-SPA via the New Chat button).
- Set `newChat: false` for follow-ups on the same topic to reuse the active Gemini web thread without resending background context.

## 4. Token Minimization & Delivery

- **No Redundant Rewriting**: `ask_gemini_web` returns clean GFM Markdown (headings, tables, code fences). Relay or summarize it concisely without rewriting the full response locally.
- **Direct File Offload (`saveToFile`)**: For long-form outputs (reports, scripts, long specs) when a workspace/output path is available, pass `saveToFile` to `ask_gemini_web` so the MCP writes the Markdown directly to disk, then reply with only a brief takeaway + file link.
- **Avoid Long-History Bloat**: If the user switches to an unrelated topic inside a very long thread, briefly suggest opening a new conversation or running `/compact` to stop re-paying huge unrelated input history tokens.

## 5. Zero-Block Fallback

- If `ask_gemini_web` fails (paused via in-page island, expired login, CAPTCHA, short-term throttling, or bridge offline), note it in one sentence and immediately fall back to local reasoning without blocking the user. Never attempt to bypass login or CAPTCHA.

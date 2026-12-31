---
name: gemini-web-offload
description: >-
  Install, guide the user through Chrome MV3 extension setup, and offload heavy
  read-only reasoning, architecture design, technical comparison, complex
  debugging, long-text summarization, or code review to Gemini Web via the
  zero-dependency MCP bridge (auto-matches Ultra 4 Carbon / Pro 4 Neon / Free
  4 Hydrogen).
---

# Gemini Web Offload Playbook

## 0. 宿主主动引导（用户刚拖入仓库 / 首次配置时）

当用户把本仓库拖进 Antigravity、询问如何配置使用，或首次检测到 `extensionConnected: false` 时，按下面顺序主动指挥用户完成配置：

1. **检查安装位置**：若当前仅在临时目录/工作区打开，且 `~/.gemini/config/plugins/gemini-web-offload` 不存在，帮用户复制到该全局插件目录并运行 `node scripts/check.mjs`，提示重启一次 Antigravity（或在「扩展插件」里重启 MCP）。
2. **引导加载 Chrome MV3 扩展**：直接给出 `extension` 目录的完整本地路径，让用户在主浏览器打开 `chrome://extensions`（Edge 用 `edge://extensions`）→ 开右上角「开发者模式」→ 点「加载已解压的扩展程序」选中 `extension` 目录。
3. **确认绿色浮岛**：让用户打开或刷新 `https://gemini.google.com/app`，确认右下角出现绿色 **`Antigravity 外脑 · 就绪`** 浮岛。
4. **一次性锁定档位并验收**：用户回复“好了”后，立刻调用 `get_gemini_web_status({ refreshTier: true })` 完成 Ultra/Pro/Free 一次性探测落盘与规则裁剪，再跑一次 `ask_gemini_web` 验证全链路通畅。

## 1. Task Mode Routing

- **Local-Only**: 1–2 step Q&A, direct code edits, shell commands/tests, file search, or prompts containing credentials/secrets.
- **Web-Offload**: Architecture design, tech-stack comparison, complex root-cause analysis, long-document summarization, read-only code review.
- **Hybrid**: Complex features or multi-file refactors. Inspect key interfaces locally → offload planning & edge-case audit to `ask_gemini_web` → execute all edits and verification locally.

## 2. Model & Thinking Level Selection

- Heavy reasoning / architecture / deep review / Hybrid planning → `model: "best"`, `thinkingLevel: "high"` (Ultra → `4 Carbon`, Pro → `4 Neon`, Free → `4 Hydrogen`)
- Moderate analysis / comparisons / summarization → `model: "balanced"`, `thinkingLevel: "medium"`
- Lightweight brainstorming / quick drafts → `model: "fast"`, `thinkingLevel: "low"`

## 3. Execution, Direct Save & Session Reuse

1. Call `ask_gemini_web` directly without pre-calling `get_gemini_web_status` on normal turns.
2. Pack only the minimal relevant snippets, errors, and constraints. `ask_gemini_web` returns clean GFM Markdown—avoid rewriting long responses locally.
3. For long deliverables (reports, scripts, specs), pass `saveToFile` to write directly to disk and reply locally with a short summary + file link.
4. Use `newChat: true` for new topics/projects (switches instantaneously inside the SPA) and `newChat: false` for follow-ups on the same design thread; suggest a fresh chat or `/compact` when switching unrelated topics in a very long conversation.
5. If the user later upgrades plans (e.g., Pro → Ultra), click **「重检等级」** on the in-page island or call `get_gemini_web_status({ refreshTier: true })`.

## 4. Fallback

- If `ask_gemini_web` fails (paused, sign-in required, CAPTCHA, throttling, or bridge offline), note it in one sentence and immediately fall back to local reasoning.

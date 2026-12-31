#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${1:-https://github.com/heaton001/gemini-web-offload.git}"
PLUGIN_DIR="${GEMINI_PLUGIN_TARGET_DIR:-${HOME}/.gemini/config/plugins/gemini-web-offload}"
EXT_DIR="${PLUGIN_DIR}/extension"

command -v node >/dev/null 2>&1 || { echo "Error: Node.js 22.4+ is required." >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
mkdir -p "$(dirname "${PLUGIN_DIR}")"

if [ -n "${SCRIPT_DIR}" ] && [ -f "${SCRIPT_DIR}/plugin.json" ] && [ -f "${SCRIPT_DIR}/mcp/server.mjs" ]; then
  if [ "${SCRIPT_DIR}" != "${PLUGIN_DIR}" ]; then
    echo "Offline mode: copying plugin bundle to ${PLUGIN_DIR}..."
    rm -rf "${PLUGIN_DIR}"
    mkdir -p "${PLUGIN_DIR}"
    cp -R "${SCRIPT_DIR}/." "${PLUGIN_DIR}/"
    rm -rf "${PLUGIN_DIR}/.git" "${PLUGIN_DIR}/node_modules" "${PLUGIN_DIR}/AGENTS.md"
  fi
else
  command -v git >/dev/null 2>&1 || { echo "Error: git is required for remote install." >&2; exit 1; }
  if [ -d "${PLUGIN_DIR}/.git" ]; then
    echo "Updating existing plugin in ${PLUGIN_DIR}..."
    git -C "${PLUGIN_DIR}" pull --ff-only
  else
    rm -rf "${PLUGIN_DIR}"
    echo "Cloning ${REPO_URL} into ${PLUGIN_DIR}..."
    git clone "${REPO_URL}" "${PLUGIN_DIR}"
  fi
fi

echo "Running zero-dependency self-check..."
node "${PLUGIN_DIR}/scripts/check.mjs"

echo ""
echo "Installed! Zero npm dependencies required."
echo "1. Restart or reload Antigravity — the MCP server, rules, and skill will load automatically."
echo "2. Open chrome://extensions -> enable Developer mode -> Load unpacked -> select:"
echo "   ${EXT_DIR}"
echo "3. Refresh https://gemini.google.com/app until the green 'Antigravity 外脑 · 就绪' island appears."

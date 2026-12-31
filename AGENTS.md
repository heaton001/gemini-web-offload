# Gemini Web Offload — 宿主自动安装与引导指令

当用户打开或拖入本目录，并表达“安装 / 配置 / 怎么用 / 启动 / 帮我弄好”等意图时，**不要让用户自己手动找文件或双击脚本**，请直接按下面流程自动执行：

## 1. 自动执行本地离线安装脚本

- **Windows**：直接运行终端命令（不要运行不带参数的 `pause` 交互批处理）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1"
  ```
- **macOS / Linux**：直接运行：
  ```bash
  bash ./install.sh
  ```
- 若脚本提示缺少 Node.js 22.4+，直接帮用户运行或给出对应系统一键安装命令（Windows：`winget install OpenJS.NodeJS.LTS`；macOS：`brew install node`），装完后重新执行上述安装脚本。

## 2. 引导用户完成仅剩的 2 步人工操作

脚本跑完 `scripts/check.mjs` 自检后，插件已安装至 `~/.gemini/config/plugins/gemini-web-offload` 且 `extension` 路径已写入剪贴板。用最简短的话指挥用户完成最后两步：

1. **重启一次 Antigravity**（让全局插件与 `v1.0.1` MCP Hub 自动拉起）。
2. **加载主浏览器扩展（10 秒）**：打开日常已登录 Google 账号的 Chrome / Edge / Brave → 地址栏输入 `chrome://extensions`（Edge 为 `edge://extensions`）→ 开右上角「开发者模式」→ 点「加载已解压的扩展程序」→ 直接 `Ctrl+V` 粘贴路径（并在回复里把完整 `extension` 绝对路径再写一遍）→ 打开或刷新 `https://gemini.google.com/app`，确认右下角出现绿色 **`Antigravity 外脑 · 就绪`** 浮岛。

## 3. 自动验收与一次性锁定会员等级

当用户回复“好了 / 变绿了 / 测一下”后：
1. 立即调用 `get_gemini_web_status({ refreshTier: true })` 完成 Ultra / Pro / Free 一次性识别落盘与规则裁剪；
2. 紧接着用 `ask_gemini_web` 跑一次简单提问验收，向用户汇报识别到的套餐等级和实测结果，告知后续所有对话已自动生效，无需再留在本目录。

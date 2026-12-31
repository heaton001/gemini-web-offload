# Gemini Web Offload (v1.0.2)

> Repository maintained by [heaton001](https://github.com/heaton001). Original author attribution is retained in `plugin.json` and `LICENSE`.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0%20npm%20packages-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-22.4%2B-339933.svg)](https://nodejs.org/)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin%20%2B%20MV3%20%2B%20MCP-4285F4.svg)](https://antigravity.google)

**零外部依赖**的 **Google Antigravity 原生插件 + Chrome MV3 浏览器扩展 + 本地 MCP 服务**：将 Antigravity 中的重度只读思考任务（架构设计、方案对比、复杂根因排查、长文总结、只读 Code Review）自动分流到你已登录的网页版 Gemini（`gemini.google.com`），吃网页端独立订阅配额，省下 Antigravity 的 Agent 额度。

---

## 最简单用法：离线解压即用（零联网、零 npm 依赖）

本插件支持**纯离线安装**并内置了 **宿主主动引导规则（Host-Guided Onboarding）**——解压后不需要研究配置文件，按下面两种方式任选其一即可：

### 做法 A：解压拖进 Antigravity，全程免动手（推荐）

1. 解压压缩包 `gemini-web-offload-offline-v1.0.2.zip`，直接把文件夹拖进 Antigravity（或打开为工作区）。
2. 对 Antigravity 说一句 **“帮我安装配置”**：
   - 宿主会自动读取根目录 `AGENTS.md`，**自动替你执行本地离线安装脚本并跑完自检**（不需要你手动双击或敲命令，免 Git、免联网、免 `npm install`），同时自动把 `extension` 路径复制到剪贴板；
   - 随后宿主会一步步指挥你重启 Antigravity、在浏览器加载扩展并自动验收识别 Ultra/Pro/Free 会员等级。

### 做法 B：手动双击安装（Windows）

1. 解压压缩包后，直接双击目录里的 **`一键安装.bat`**（macOS / Linux 在目录终端运行 `bash install.sh`）。
2. **重启 Antigravity** → 打开主浏览器 `chrome://extensions`（Edge 用 `edge://extensions`）→ 开右上角「开发者模式」→ 点「加载已解压的扩展程序」→ 直接 `Ctrl+V` 粘贴路径并确认。
3. 刷新 `https://gemini.google.com/app`，看到右下角绿色 **`Antigravity 外脑 · 就绪`** 浮岛后，在 Antigravity 里说一句“**扩展装好了，帮我识别等级并测一下**”即全部搞定！

---

## 核心特性（v1.0.2）

- **零 npm 依赖、秒级启动**：纯 Node.js 原生实现 Stdio MCP、RFC 6455 WebSocket 服务端与原生 CDP 兜底；无需 `npm install`，冷启动 <50ms。
- **主浏览器 MV3 扩展模式（推荐）**：
  - 直接复用你日常主浏览器（Chrome / Edge / Brave）里已登录的 Google 账号，**零二次登录、零 `HeadlessChrome` 指纹、零额外浏览器进程**；
  - 后台静默非激活标签页执行（`active: false`），不抢窗口焦点；
  - `newChat: true` 在 SPA 页面内直接点击「发起新对话」秒切，无整页重载卡顿。
- **页内控制浮岛（In-Page Control Island）**：在 `gemini.google.com` 页面右下角自动注入自适应深/浅色模式的极简浮条，显示连接状态、锁定档位（`ULTRA` / `PRO` / `FREE`）与运行态，提供 **「暂停 / 恢复」** 和 **「重检等级」** 按钮。
- **极致省 Token 链路（GFM 原样直出 + `saveToFile` 落盘）**：
  - 网页端提取器完整保留 GFM Markdown（标题、段落、列表、表格、代码块），宿主拿到后免重排直出，省掉本地 Output Token 二次改写；
  - `ask_gemini_web` 支持可选 `saveToFile` 参数：长文/脚本/方案由 MCP 直接写盘，仅向宿主返回简短确认与 180 字预览，把大段文本的本地读写双端 Token 消耗压到最低；
  - 内置长对话防膨胀提醒（长会话切新话题自动提示新开对话或执行 `/compact`）。
- **宿主主动引导 + 一次性会员等级落盘裁剪**：首次联通后扫描一次已解锁模型，识别 **Ultra / Pro / Free** 并落盘 `tier-profile.json`，同时自动把插件目录内的规则裁剪为该等级专属单套配置（删除其他套餐分支）；后续调用若页面已停在目标模型，零菜单点击直发。
- **多会话单端口 Leader / Follower Hub**：同时开多个 Antigravity App / IDE / CLI 窗口自动共享 `127.0.0.1:19223` 连接（`0600` 本地随机 Token 鉴权），绝不端口冲突。
- **零 Playwright 原生 CDP 自动兜底**：未加载扩展时自动回退到本机最小化 Chrome CDP 桥接；网页端异常、被暂停或触发频控时立即触发 Zero-Block Fallback 回退本地推理。

---

## 完整操作流程（手动安装参考）

### 环境要求
- **Node.js 22.4+**（使用内置 `fetch` 与全局 `WebSocket`）
- **Chrome / Edge / Brave**（支持 MV3 扩展）
- **Google Antigravity**（桌面 App / IDE / `agy` CLI）
- 可访问 `https://gemini.google.com` 的 Google 账号（Free / Pro / Ultra 均可）

### 第 1 步：安装插件包（离线解压优先）

* **Windows 离线包**：解压后直接双击 **`一键安装.bat`**（或在目录内运行 `powershell -ExecutionPolicy Bypass -File .\install.ps1`）
* **macOS / Linux 离线包**：解压后在目录内运行 `bash install.sh`
* **Antigravity CLI（在线安装备选）**：
  ```bash
  agy plugin install https://github.com/heaton001/gemini-web-offload
  ```

安装完成后，**重启一次 Antigravity**（或在左侧栏 **扩展插件 / Customizations** 中重启 `gemini-web-offload-bridge`），插件内置的 MCP、规则与 Skill 会全部自动生效，无需手动编辑 `mcp_config.json`。

### 第 2 步：加载浏览器 MV3 扩展（10 秒完成）

1. 在你平时已登录 Google 账号的主浏览器打开扩展管理页：
   - Chrome：`chrome://extensions`
   - Edge：`edge://extensions`
   - Brave：`brave://extensions`
2. 打开右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选中插件包里的 **`extension`** 文件夹：
   - 默认路径（Windows）：`C:\Users\<你的用户名>\.gemini\config\plugins\gemini-web-offload\extension`
   - 默认路径（macOS / Linux）：`~/.gemini/config/plugins/gemini-web-offload/extension`
   - *(如从 Release 单独下载了 `gemini-web-offload-extension-v1.0.2.zip`，解压后选中解压目录即可。)*

### 第 3 步：确认绿色状态浮岛

打开或刷新 `https://gemini.google.com/app`，看到页面右下角出现绿色状态条即表示已连上 Antigravity：

```text
● Antigravity 外脑  [PRO]  就绪  [暂停]  [重检等级]
```

* **绿点 · 就绪**：已与本地 MCP Hub 建连，随时可接单；
* **黄点 · 思考中...**：Antigravity 正在通过网页版进行外包推理；
* **红点 · 已暂停**：点击「暂停」后，Antigravity 不会操作网页版，自动回退本地推理；
* **灰点 · 未连接**：本地 Antigravity MCP 尚未启动，重启 Antigravity 后会自动重连。

### 第 4 步：首次一次性等级识别与验收

回到 Antigravity 对它说一声“**扩展装好了，帮我识别等级并测一下**”，宿主会自动：
1. 调用 `get_gemini_web_status({ refreshTier: true })` 识别当前账号是 **Ultra / Pro / Free** 并落盘 `tier-profile.json`；
2. 将插件规则裁剪为当前账号专属单套配置；
3. 跑通一次真实问答验收。之后日常所有对话就会全自动按规则分流！

---

## 包内目录结构

```text
gemini-web-offload/
├── plugin.json                      # Antigravity 原生插件清单
├── mcp_config.json                  # MCP 挂载配置（直接启动 mcp/server.mjs）
├── package.json                     # 零依赖元信息与自检脚本入口
├── install.ps1 / install.sh         # Windows / macOS / Linux 一键安装脚本
├── 一键安装.bat                      # Windows 双击安装快捷脚本
├── extension/                       # Chrome / Edge / Brave MV3 扩展源码
│   ├── manifest.json                # 最小权限：tabs, alarms, storage
│   ├── background.js                # 本地 WebSocket 连接、保活与静默 Tab 调度
│   ├── content.js                   # SPA 秒切新对话、模型/思考等级切换、Markdown 抽取与浮岛 UI
│   └── island.css                   # 自适应深/浅色模式浮岛样式
├── mcp/                             # 零依赖本地 MCP 核心
│   ├── server.mjs                   # Stdio MCP + 单端口 Leader/Follower Hub (127.0.0.1:19223)
│   ├── ws-server.mjs                # 纯 Node 原生 RFC 6455 WebSocket 服务端
│   ├── tier-store.mjs               # 一次性会员等级落盘 (tier-profile.json) + 规则自动裁剪
│   └── cdp-fallback.mjs             # 零 Playwright 原生 CDP 兜底引擎
├── rules/AGENTS.md                  # 宿主主动引导 + 三档自动分流常驻规则
├── skills/gemini-web-offload/SKILL.md
└── scripts/check.mjs                # 零依赖端到端自检套件
```

---

## 自动分流策略与会员档位对照

| 任务模式 | 典型场景 | 执行方式 |
| :--- | :--- | :--- |
| **Local-Only（留在本地）** | 1–2 步简单问答、小改代码、跑命令/单测、文件搜索、含密钥或敏感凭证 | 绝不外包，直接本地处理 |
| **Web-Offload（纯外包思考）** | 架构设计、技术选型对比、复杂根因排查、长文总结、只读 Code Review | 本地摘最小必要上下文 → 调 `ask_gemini_web` 拿结论 |
| **Hybrid（外脑规划 + 本地施工）** | 复杂新功能开发、跨多文件重构 | 本地摸清接口 → 网页版出改造方案与边界审计 → 全部写代码与测试在本地完成 |

| 识别到的账号等级 | 重度推理 / 架构 / 规划 | 中等分析 / 对比 / 总结 | 轻量脑暴 / 草稿 |
| :--- | :--- | :--- | :--- |
| **Ultra** | `4 Carbon` + 高思考 | `4 Neon` + 中思考 | `4 Hydrogen` + 低思考 |
| **Pro** | `4 Neon` + 高思考 | `4 Neon` + 中思考 | `4 Hydrogen` + 低思考 |
| **Free** | `4 Hydrogen` + 中思考 | `4 Hydrogen` + 低思考 | `4 Hydrogen` + 低思考 |

* **升级套餐后刷新**：点击页内浮岛的 **「重检等级」** 按钮，或让 Antigravity 调用 `get_gemini_web_status({ refreshTier: true })`。

---

## 可选环境变量与自检命令

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_BRIDGE_PORT` | `19223` | 本地 Leader/Follower Hub 与扩展 WebSocket 通信端口（仅绑定 `127.0.0.1`） |
| `GEMINI_CHROME_MODE` | `auto` | 仅 CDP 兜底模式生效：`auto`（首次可见，之后真实 Chrome 最小化，避开 `HeadlessChrome` 服务端挂起）/ `minimized` / `visible` / `headless` |
| `GEMINI_CDP_URL` | `http://127.0.0.1:9222` | CDP 兜底模式调试地址 |
| `GEMINI_CHROME_PATH` | 自动探测 | 自定义 Chrome / Chromium 可执行文件路径 |

运行自检测试套件：
```bash
node scripts/check.mjs
```

---

## Compliance & Disclaimer（合规与免责声明）

- **独立开源项目**：本项目为独立社区开源工具，与 Google LLC 无任何隶属、赞助或背书关系。
- **不逆向、不绕过**：本项目仅在用户本机通过浏览器扩展或本地 CDP 辅助操作用户自己已登录的真实浏览器会话，**不逆向私有接口、不抓取或上传账号凭据、不尝试绕过任何身份验证或人机验证（CAPTCHA）**。
- **本地安全与可控性**：本地 Hub 仅绑定 `127.0.0.1`，扩展连接校验 `chrome-extension://` / `moz-extension://` Origin，多会话转发校验 `0600` 权限本地随机 Token；用户可随时通过页内浮岛一键「暂停」接管。
- **隐私与使用风险**：内置规则已禁止外包含 API Key、密码或机密凭证的提示词，请勿主动向网页端发送敏感信息。高频自动化请求可能触发网页端短时频控，请合理使用并自行承担相关平台条款风险。本项目按 [MIT License](LICENSE) 提供，不对因使用或误配置导致的账号限制或数据损失承担责任。

---

## 作者与推荐资源

- **作者 B 站主页**：[https://space.bilibili.com/1510310](https://space.bilibili.com/1510310)
- **商图策（全球电商视觉生产平台）**：[https://shangtuce.cn](https://shangtuce.cn)（`shangtuce.cn`）
- **高性价比 AI 模型 / 视频站推荐**：[https://www.zzai.app/?s=AKKu.gh](https://www.zzai.app/?s=AKKu.gh) — ¥0.02/s 的 MiniMax H3、¥0.4 的 Seedance 2.5 以及 ¥0.1 起的 HappyWan 网站

---

## 开源协议

[MIT License](LICENSE)

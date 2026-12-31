param(
  [string]$RepoUrl = 'https://github.com/heaton001/gemini-web-offload.git',
  [string]$TargetDir = ''
)

$ErrorActionPreference = 'Stop'

$PluginDir = if ($TargetDir) {
  $TargetDir
} else {
  Join-Path $env:USERPROFILE '.gemini\config\plugins\gemini-web-offload'
}
$ExtDir = Join-Path $PluginDir 'extension'

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Error '未检测到 Node.js，请先安装 Node.js 22.4+（https://nodejs.org/）后再运行。'
}

$NodeVer = (node -v).Trim()
Write-Host "检测到 Node.js: $NodeVer"

New-Item -ItemType Directory -Path (Split-Path $PluginDir -Parent) -Force | Out-Null

# Offline-first: if plugin.json & mcp\server.mjs exist next to this script, copy locally without Git or internet.
$LocalSource = if ($PSScriptRoot) { $PSScriptRoot } else { '' }
$IsLocalBundle = $LocalSource -and (Test-Path (Join-Path $LocalSource 'plugin.json')) -and (Test-Path (Join-Path $LocalSource 'mcp\server.mjs'))

if ($IsLocalBundle) {
  $ResolvedSrc = (Resolve-Path $LocalSource).Path
  $ResolvedDst = if (Test-Path $PluginDir) { (Resolve-Path $PluginDir).Path } else { $PluginDir }

  if ($ResolvedSrc -ieq $ResolvedDst) {
    Write-Host "当前目录已是目标插件目录：$PluginDir"
  } else {
    Write-Host "离线模式：正在复制插件文件到 $PluginDir ..."
    if (Test-Path $PluginDir) {
      Remove-Item -Recurse -Force $PluginDir
    }
    New-Item -ItemType Directory -Path $PluginDir -Force | Out-Null
    Get-ChildItem -Path $LocalSource -Force |
      Where-Object { $_.Name -notin @('.git', 'node_modules', 'AGENTS.md') } |
      Copy-Item -Destination $PluginDir -Recurse -Force
  }
} else {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error '未检测到本地离线包，且系统未安装 git。请下载离线压缩包解压后双击 一键安装.bat。'
  }
  if (Test-Path (Join-Path $PluginDir '.git')) {
    Write-Host "正在更新已有插件：$PluginDir ..."
    git -C $PluginDir pull --ff-only
  } else {
    if (Test-Path $PluginDir) {
      Remove-Item -Recurse -Force $PluginDir
    }
    Write-Host "正在克隆 $RepoUrl 到 $PluginDir ..."
    git clone $RepoUrl $PluginDir
  }
}

Write-Host '正在运行零依赖自检 (scripts/check.mjs)...'
node (Join-Path $PluginDir 'scripts\check.mjs')
if ($LASTEXITCODE -ne 0) {
  Write-Error '自检未通过，请检查 Node.js 版本是否为 22.4+。'
}

try {
  Set-Clipboard -Value $ExtDir
  $ClipHint = '（已自动复制到剪贴板，打开文件夹选择框直接 Ctrl+V 即可）'
} catch {
  $ClipHint = ''
}

Write-Host ''
Write-Host '============================================================'
Write-Host '安装并自检完成！（零 npm 依赖，无需联网）'
Write-Host '============================================================'
Write-Host "1. 重启或重载 Antigravity 后，插件、MCP 与自动分流规则会自动生效。"
Write-Host "2. 打开你平时已登录 Gemini 的主浏览器（Chrome / Edge / Brave）："
Write-Host "   - 地址栏输入 chrome://extensions（Edge 用 edge://extensions）"
Write-Host "   - 打开右上角「开发者模式」"
Write-Host "   - 点「加载已解压的扩展程序」，选择下面目录$ClipHint："
Write-Host "     $ExtDir"
Write-Host "3. 刷新 https://gemini.google.com/app，右下角出现绿色「Antigravity 外脑 · 就绪」浮岛即可使用。"
Write-Host '============================================================'

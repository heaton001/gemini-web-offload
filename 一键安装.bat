@echo off
chcp 65001 >nul
echo 正在启动 Gemini Web Offload 离线一键安装...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if /i "%~1"=="--no-pause" exit /b %ERRORLEVEL%
echo.
pause

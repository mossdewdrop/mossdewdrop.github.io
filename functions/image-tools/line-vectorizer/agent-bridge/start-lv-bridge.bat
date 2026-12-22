@echo off
chcp 65001 >nul
setlocal
rem Start the line-vectorizer local AI bridge daemon.
rem Pairing code and work directory are printed in this window; keep it open.
if "%LV_BRIDGE_WORKDIR%"=="" (
  if not exist "%USERPROFILE%\lv-agent" mkdir "%USERPROFILE%\lv-agent"
  set "LV_BRIDGE_WORKDIR=%USERPROFILE%\lv-agent"
)
node "%~dp0lv-bridge.mjs" %*
if errorlevel 1 pause
endlocal

@echo off
rem Windows convenience wrapper for scripts/dsh-superagent.ps1 (requires PowerShell 7 `pwsh`).
where pwsh >nul 2>nul
if errorlevel 1 (
  echo pwsh ^(PowerShell 7^) is required for scripts/dsh-superagent.ps1. 1>&2
  exit /b 1
)
pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-superagent.ps1" %*
exit /b %ERRORLEVEL%

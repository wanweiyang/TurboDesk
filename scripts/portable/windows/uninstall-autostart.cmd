@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$path = Join-Path ([Environment]::GetFolderPath('Startup')) 'TurboDesk.lnk';" ^
  "if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }"
if errorlevel 1 (
  pause
  exit /b 1
)
echo TurboDesk login startup disabled. A running proxy is not stopped.
pause

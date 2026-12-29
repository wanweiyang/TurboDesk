@echo off
setlocal DisableDelayedExpansion
set "TURBODESK_EXE=%~dp0TurboDesk.exe"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$exe = $env:TURBODESK_EXE;" ^
  "if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Extract TurboDesk.exe next to this script.' };" ^
  "$path = Join-Path ([Environment]::GetFolderPath('Startup')) 'TurboDesk.lnk';" ^
  "$link = (New-Object -ComObject WScript.Shell).CreateShortcut($path);" ^
  "$link.TargetPath = $exe; $link.Arguments = '--background';" ^
  "$link.WorkingDirectory = [IO.Path]::GetDirectoryName($exe); $link.Save()"
if errorlevel 1 (
  pause
  exit /b 1
)
echo TurboDesk will start in the background at your next login.
pause

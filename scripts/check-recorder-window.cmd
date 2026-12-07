@echo off
setlocal
title Understudy Recorder window check
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0check-recorder-window.ps1"
if errorlevel 1 echo If your PC blocks this check, follow your organisation's support policy.
echo.
pause

@echo off
setlocal EnableExtensions
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js not found. Installing Node.js LTS...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; if (Get-Command winget -ErrorAction SilentlyContinue) { winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements } else { $vfDir=Join-Path $env:LOCALAPPDATA 'VeriForge'; New-Item -ItemType Directory -Force -Path $vfDir | Out-Null; $arch=if($env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){'arm64'}else{'x64'}; $zip=Join-Path $env:TEMP 'node-lts.zip'; Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-' + $arch + '.zip') -OutFile $zip; Expand-Archive -Force -Path $zip -DestinationPath $vfDir }"
  set "PATH=C:\Program Files\nodejs;%LOCALAPPDATA%\VeriForge\node-v22.14.0-win-x64;%LOCALAPPDATA%\VeriForge\node-v22.14.0-win-arm64;%PATH%"
)
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install it from https://nodejs.org and re-run.
  pause
  exit /b 1
)
node "%~dp0bin\local-llm.mjs" %*
exit /b %errorlevel%

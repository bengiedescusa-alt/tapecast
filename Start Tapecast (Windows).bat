@echo off
rem Double-click to start Tapecast on Windows.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Tapecast needs Node.js. Install the current LTS version from https://nodejs.org/en/download
  echo then double-click Start Tapecast again.
  start "" "https://nodejs.org/en/download"
) else (
  node launch.mjs
)
echo.
echo Tapecast has stopped.
pause

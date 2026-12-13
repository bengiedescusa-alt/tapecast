@echo off
rem Double-click to start the recorder on Windows.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo The recorder needs Node.js. Install the current LTS version from https://nodejs.org/en/download
  echo then double-click Start again.
  start "" "https://nodejs.org/en/download"
) else (
  node launch.mjs
)
echo.
echo The recorder has stopped.
pause

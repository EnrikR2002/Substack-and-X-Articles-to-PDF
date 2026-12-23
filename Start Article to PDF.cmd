@echo off
setlocal
title Article to PDF

cd /d "%~dp0"

echo.
echo   Article to PDF
echo   ==============
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo   Node.js was not found on this computer.
  echo   Install the LTS build from https://nodejs.org and run this again.
  echo.
  pause
  exit /b 1
)

set NEED_BUILD=0

node scripts\launch-check.mjs install
if errorlevel 1 (
  echo   Installing dependencies. This takes a couple of minutes the first time
  echo   and after an update...
  echo.
  call npm install --no-audit --no-fund
  if errorlevel 1 goto failed
  node scripts\launch-check.mjs installed
  set NEED_BUILD=1
)

node scripts\launch-check.mjs build
if errorlevel 1 set NEED_BUILD=1
if %NEED_BUILD%==1 (
  echo   Building the app. This happens once, and again after any code change...
  echo.
  call npm run build
  if errorlevel 1 goto failed
)

echo.
echo   Starting on http://localhost:3000
echo   Leave this window open while you use it. Press Ctrl+C to stop.
echo.

set "LOCAL_AUTO_SHUTDOWN=1"
start "" "http://localhost:3000"
call npm run start
goto :eof

:failed
echo.
echo   Something went wrong above. Copy the error text if you need help.
echo.
pause
exit /b 1

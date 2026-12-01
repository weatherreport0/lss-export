@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
pushd "%SCRIPT_DIR%" >nul

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or is not available in PATH.
  echo Install Node.js, then run this file again.
  popd >nul
  pause
  exit /b 1
)

node "%SCRIPT_DIR%lss-browser-login-export.mjs" %*
set "EXIT_CODE=%ERRORLEVEL%"

popd >nul

if not "%EXIT_CODE%"=="0" (
  echo.
  echo Export failed. See the error above.
  pause
)

exit /b %EXIT_CODE%


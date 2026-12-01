@echo off
setlocal
chcp 65001 >nul

set "SCRIPT_DIR=%~dp0"
set "SOURCE_FILE=%~1"
set "TARGET_DIR=%~2"

if "%SOURCE_FILE%"=="" set "SOURCE_FILE=%SCRIPT_DIR%players.txt"
if "%TARGET_DIR%"=="" if defined KANKA_PLAYERS_DIR set "TARGET_DIR=%KANKA_PLAYERS_DIR%"
if "%TARGET_DIR%"=="" set "TARGET_DIR=G:\Coding\kanka-develop\campaign-scenarios\Players"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or is not available in PATH.
  echo Install Node.js, then run this file again.
  exit /b 1
)

node "%SCRIPT_DIR%parse-players-to-kanka.mjs" "%SOURCE_FILE%" "%TARGET_DIR%"
exit /b %ERRORLEVEL%

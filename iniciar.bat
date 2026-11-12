@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo ERRO: Node.js 22 ou mais recente nao encontrado no PATH.
  echo Instale o Node.js LTS e reabra este arquivo.
  pause
  exit /b 1
)
start "" "http://127.0.0.1:4177"
node server.js
if errorlevel 1 pause

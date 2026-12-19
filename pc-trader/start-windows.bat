@echo off
cd /d "%~dp0"
title PC scalper - Binance DEMO
if not exist config.json (
  copy config.example.json config.json >nul
  echo Opening config.json - paste your Binance DEMO key and secret, save, close Notepad.
  notepad config.json
)
node scalper.mjs
pause

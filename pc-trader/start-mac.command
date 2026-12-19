#!/bin/bash
cd "$(dirname "$0")"
if [ ! -f config.json ]; then
  cp config.example.json config.json
  echo "Opening config.json - paste your Binance DEMO key and secret, save, then come back here and press Enter."
  open -e config.json
  read -r
fi
node scalper.mjs

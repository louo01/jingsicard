#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "================================================="
  echo "  找不到 Node.js！請先安裝 LTS 版本：https://nodejs.org"
  echo "================================================="
  read -r -p "按 Enter 結束..." _
  exit 1
fi

echo "正在啟動「心靈轉折王」多人連線遊戲伺服器..."
node server.js --open

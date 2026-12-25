@echo off
chcp 65001 >nul
title 心靈轉折王｜多人連線靜思語卡牌遊戲
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo =================================================
  echo   找不到 Node.js！請先安裝一次即可永久一鍵啟動。
  echo   下載網址：https://nodejs.org （建議選 LTS 版）
  echo =================================================
  echo.
  pause
  exit /b 1
)

echo.
echo 正在啟動「心靈轉折王」多人連線遊戲伺服器...
echo 啟動成功後會自動為您開啟瀏覽器！
node server.js --open
echo.
pause

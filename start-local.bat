@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 ShareMovie 极简一起看服务...
start "" "http://localhost:3000"
python server.py
pause

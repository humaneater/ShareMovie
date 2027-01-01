@echo off
chcp 65001 >nul
cd /d "%~dp0"
title ShareMovie (Serveo)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-serveo.ps1" %*
if errorlevel 1 pause

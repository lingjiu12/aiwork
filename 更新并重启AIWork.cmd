@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\aiwork-launcher.ps1" -Mode rebuild
if errorlevel 1 pause

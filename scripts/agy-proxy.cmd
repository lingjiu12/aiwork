@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0agy-proxy.ps1" %*
exit /b %ERRORLEVEL%

@echo off
rem archon-pgsql entry point for cmd.exe: runs archon-pgsql.ps1 beside it.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0archon-pgsql.ps1" %*
exit /b %ERRORLEVEL%

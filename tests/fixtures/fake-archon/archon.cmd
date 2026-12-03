@echo off
rem The test stand-in for `archon` on Windows; see fake-archon.ts.
bun "%~dp0fake-archon.ts" %*
exit /b %ERRORLEVEL%

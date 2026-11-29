@echo off
rem Nostalgia Orbit — local living-room launcher (Windows)
rem Double-click "Nostalgia Orbit.vbs" instead of this file.

set PORT=8123

rem Start the server in the background, hidden.
start /min "" node "%~dp0local\server.mjs" %PORT%

rem Give it a moment to bind, then open the TV in an app window (Edge is always present on Win 11).
timeout /t 2 /nobreak >nul
start "" msedge --app=http://127.0.0.1:%PORT% --start-fullscreen --window-size=1920,1080 --disable-features=msEdgeSidebarV2

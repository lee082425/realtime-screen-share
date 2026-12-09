@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo ============================================
echo   Starting screen-share server...
echo.
echo   PC:    https://localhost:8443
echo   Phone: https://10.53.172.197:8443
echo.
echo   Keep this window OPEN while using it.
echo   Press Ctrl+C to stop.
echo ============================================
echo.
call npm start
echo.
echo Server stopped.
pause

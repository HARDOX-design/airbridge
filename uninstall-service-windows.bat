@echo off
setlocal

echo ============================================================
echo   Uninstalling AirBridge Windows Background Service
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\AirBridge.vbs"
set "SENDTO_VBS=%APPDATA%\Microsoft\Windows\SendTo\Send with AirBridge.vbs"

if exist "%VBS_FILE%" (
    del /f /q "%VBS_FILE%"
    echo [OK] Removed startup shortcut: %VBS_FILE%
) else (
    echo [*] Startup shortcut was not found.
)

REM Remove per-user HKCU Windows Explorer context-menu verbs and SendTo launcher
where node >nul 2>nul
if %ERRORLEVEL% equ 0 (
    if exist "%SCRIPT_DIR%bin\airbridge.js" (
        node "%SCRIPT_DIR%bin\airbridge.js" uninstall-context-menu >nul 2>nul
    )
)
reg delete "HKCU\Software\Classes\*\shell\SendWithAirBridge" /f >nul 2>nul
reg delete "HKCU\Software\Classes\Directory\shell\SendWithAirBridge" /f >nul 2>nul
if exist "%SENDTO_VBS%" (
    del /f /q "%SENDTO_VBS%"
    echo [OK] Removed SendTo launcher: %SENDTO_VBS%
)
echo [OK] Cleaned up HKCU Explorer context-menu entries.

REM Kill any running node instance on port 5050
for /f "tokens=5" %%a in ('netstat -aon ^| find ":5050" ^| find "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>nul
    echo [OK] Stopped AirBridge background process (PID: %%a)
)

echo.
echo [SUCCESS] AirBridge Windows background service uninstalled successfully.
echo.
pause

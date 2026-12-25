@echo off
setlocal

set "SERVICE_ARGS="
set "UNINSTALL_CONTEXT_MENU=1"
:parse_args
if "%~1"=="" goto args_done
if /I "%~1"=="--no-context-menu" (
    set "SERVICE_ARGS=--no-context-menu"
    set "UNINSTALL_CONTEXT_MENU=0"
)
if /I "%~1"=="/no-context-menu" (
    set "SERVICE_ARGS=--no-context-menu"
    set "UNINSTALL_CONTEXT_MENU=0"
)
if /I "%~1"=="--help" (
    echo Usage: uninstall-service-windows.bat [--no-context-menu]
    echo.
    echo Options:
    echo   --no-context-menu  Keep the Windows Explorer context menu ^(HKCU^) and SendTo action
    exit /b 0
)
shift
goto parse_args
:args_done

echo ============================================================
echo   Uninstalling AirBridge Windows Background Service
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"

where node >nul 2>nul
if %ERRORLEVEL% equ 0 (
    if exist "%SCRIPT_DIR%bin\airbridge.js" (
        node "%SCRIPT_DIR%bin\airbridge.js" service uninstall %SERVICE_ARGS%
        echo.
        pause
        exit /b %ERRORLEVEL%
    )
)

REM Minimal fallback when Node.js is unavailable
set "VBS_FILE=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AirBridge.vbs"
set "SENDTO_VBS=%APPDATA%\Microsoft\Windows\SendTo\Send with AirBridge.vbs"
if exist "%VBS_FILE%" del /f /q "%VBS_FILE%"
if "%UNINSTALL_CONTEXT_MENU%"=="1" (
    reg delete "HKCU\Software\Classes\*\shell\SendWithAirBridge" /f >nul 2>nul
    reg delete "HKCU\Software\Classes\Directory\shell\SendWithAirBridge" /f >nul 2>nul
    if exist "%SENDTO_VBS%" del /f /q "%SENDTO_VBS%"
)

set "TARGET_PORT=%PORT%"
if "%TARGET_PORT%"=="" set "TARGET_PORT=5050"
for /f "tokens=5" %%a in ('netstat -aon ^| find ":%TARGET_PORT%" ^| find "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>nul
)

echo.
echo [SUCCESS] AirBridge Windows background service uninstalled successfully.
echo.
pause

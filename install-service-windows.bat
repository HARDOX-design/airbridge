@echo off
setlocal

set "SERVICE_ARGS="
:parse_args
if "%~1"=="" goto args_done
if /I "%~1"=="--no-context-menu" set "SERVICE_ARGS=--no-context-menu"
if /I "%~1"=="/no-context-menu" set "SERVICE_ARGS=--no-context-menu"
if /I "%~1"=="--help" (
    echo Usage: install-service-windows.bat [--no-context-menu]
    echo.
    echo Options:
    echo   --no-context-menu  Skip registering the Windows Explorer context menu ^(HKCU^) and SendTo action
    exit /b 0
)
shift
goto parse_args
:args_done

echo ============================================================
echo   Installing AirBridge 24/7 Windows Background Service
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"

REM Ensure Node.js is available
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Node.js is required to install the AirBridge background service.
    echo Please install Node.js from https://nodejs.org
    pause
    exit /b 1
)

REM Build frontend if missing
if not exist "%SCRIPT_DIR%server\public\index.html" (
    echo [*] Building frontend bundle...
    cd /d "%SCRIPT_DIR%frontend"
    call npm run build
    cd /d "%SCRIPT_DIR%"
)

node "%SCRIPT_DIR%bin\airbridge.js" service install %SERVICE_ARGS%
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Failed to install AirBridge background service.
    pause
    exit /b 1
)

pause

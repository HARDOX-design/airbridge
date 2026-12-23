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

REM Stop any running AirBridge server using persisted port / runtime PID metadata
set "TARGET_PORT=%PORT%"
where node >nul 2>nul
if %ERRORLEVEL% equ 0 (
    if exist "%SCRIPT_DIR%bin\airbridge.js" (
        node "%SCRIPT_DIR%bin\airbridge.js" stop >nul 2>nul
    )
    if "%TARGET_PORT%"=="" (
        for /f "usebackq delims=" %%p in (`node -e "const fs=require('fs'),path=require('path'),root=process.argv[1];const {getAppDataDir}=require(path.join(root,'server/lib/stateStore'));const {resolveStartupNetworkConfig}=require(path.join(root,'server/lib/networkSettings'));let s;try{s=JSON.parse(fs.readFileSync(path.join(getAppDataDir(process.env),'.airbridge_state.json'),'utf8')).networkSettings;}catch{}console.log(resolveStartupNetworkConfig(process.env,s).httpPort);" "%SCRIPT_DIR%" 2^>nul`) do (
            set "TARGET_PORT=%%p"
        )
    )
)
if "%TARGET_PORT%"=="" set "TARGET_PORT=5050"

for /f "tokens=5" %%a in ('netstat -aon ^| find ":%TARGET_PORT%" ^| find "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>nul
    echo [OK] Stopped AirBridge background process (PID: %%a)
)

echo.
echo [SUCCESS] AirBridge Windows background service uninstalled successfully.
echo.
pause

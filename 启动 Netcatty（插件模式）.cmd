@echo off
setlocal
set "NETCATTY_EXE=C:\Program Files\Netcatty\Netcatty.exe"
if not exist "%NETCATTY_EXE%" (
  echo Netcatty was not found at %NETCATTY_EXE%.
  pause
  exit /b 1
)

tasklist /FI "IMAGENAME eq Netcatty.exe" | find /I "Netcatty.exe" >nul
if not errorlevel 1 (
  echo Netcatty is already running without plugin mode.
  echo Close all Netcatty windows first, then run this launcher again.
  echo.
  pause
  exit /b 1
)

set "NETCATTY_PLUGIN_DEV=1"
start "" "%NETCATTY_EXE%"

@echo off
chcp 65001 >nul
"%~dp0native-host\ems-host.exe" --install %1
if errorlevel 1 (
  echo.
  echo [ERROR] Native host registration failed.
  pause
  exit /b 1
)
echo.
echo [DONE] Please click Reload on the extension page if it is already open.
pause

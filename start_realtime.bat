@echo off
setlocal
cd /d "%~dp0"
set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -c "import websockets" >nul 2>nul
if errorlevel 1 (
  echo [CANoe Like] Missing dependency: websockets
  echo Run: "%PY%" -m pip install -r bridge\requirements.txt
  echo.
  pause
  exit /b 1
)
echo [CANoe Like] Starting bridge manager...
echo [CANoe Like] Page: http://127.0.0.1:8766/
"%PY%" "bridge\manager.py" --open-browser

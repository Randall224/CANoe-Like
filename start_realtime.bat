@echo off
chcp 65001 >nul 2>nul
setlocal
cd /d "%~dp0"
title CANoe Like Bridge

set "PAGE_URL=https://canoe-like.pages.dev/"
set "SCRIPT_NAME=%~nx0"

echo.
echo   CANoe Like - Local CAN Bridge
echo   ----------------------------------------------------
echo.

if not exist "bridge\manager.py"    goto :no_unzip
if not exist "bridge\can_bridge.py" goto :no_unzip

set "PY_EXE="
set "PY_OK="

for %%V in (314 313 312 311 310 39) do call :try_ver %%V
if defined PY_OK goto :py_ready

call :try_py ".venv\Scripts\python.exe"
call :try_py "venv\Scripts\python.exe"
if defined PY_OK goto :py_ready

for /f "delims=" %%P in ('where python 2^>nul') do call :try_path "%%P"
if defined PY_OK goto :py_ready

for /f "delims=" %%Q in ('py -3 -c "import sys; print(sys.executable)" 2^>nul') do call :try_py "%%Q"
if defined PY_OK goto :py_ready

if defined PY_EXE goto :old_python
goto :no_python

:py_ready
echo   [OK] Python: %PY_EXE%

set "MISS="
"%PY_EXE%" -c "import can" >nul 2>nul
if errorlevel 1 set "MISS=python-can"

"%PY_EXE%" -c "import websockets" >nul 2>nul
if not errorlevel 1 goto :check_miss
if defined MISS (set "MISS=%MISS% websockets") else (set "MISS=websockets")

:check_miss
if defined MISS goto :deps_missing

echo   [OK] Core dependencies: python-can, websockets

"%PY_EXE%" -c "import serial" >nul 2>nul
if errorlevel 1 echo   [WARN] Optional "pyserial" not installed (needed only for slcan / serial CAN adapters).

echo.
echo   [WARN] Startup messages about Kvaser, Vector (vxlapi), CMSG_SPACE, or uptime
echo          are normal driver probes from python-can and can be ignored if unused.
echo   ----------------------------------------------------
echo   [RUN] Listening on 127.0.0.1:8766 and opening %PAGE_URL%
echo         Close this window or press Ctrl+C to stop.
echo.

start "" "%PAGE_URL%"

"%PY_EXE%" "bridge\manager.py" --page-url "%PAGE_URL%"
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo   [ERR] Bridge exited with code %EXIT_CODE%. Check messages above (e.g. port 8766 in use).
    pause
)
endlocal & exit /b %EXIT_CODE%

:try_ver
if defined PY_OK exit /b 0
call :try_py "%LOCALAPPDATA%\Programs\Python\Python%1\python.exe"
call :try_py "%ProgramFiles%\Python%1\python.exe"
exit /b 0

:try_path
if defined PY_OK exit /b 0
echo "%~1" | findstr /i "WindowsApps" >nul
if not errorlevel 1 exit /b 0
call :try_py "%~1"
exit /b 0

:try_py
if defined PY_OK exit /b 0
if not exist "%~1" exit /b 0
"%~1" -c "import sys" >nul 2>nul
if errorlevel 1 exit /b 0
if not defined PY_EXE set "PY_EXE=%~1"
"%~1" -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul
if errorlevel 1 exit /b 0
set "PY_OK=1"
exit /b 0

:no_unzip
echo   [ERR] Missing bridge\manager.py or bridge\can_bridge.py.
echo         Extract the full archive to a folder first; do not run inside a zip preview.
echo.
pause
endlocal & exit /b 1

:no_python
echo   [ERR] Python 3.9+ not found (or not added to PATH).
echo         Install from https://www.python.org/downloads/windows/ and check "Add python.exe to PATH",
echo         then close this window and run %SCRIPT_NAME% again.
echo.
pause
endlocal & exit /b 1

:old_python
echo   [ERR] Python 3.9+ is required. Found: %PY_EXE%
echo.
pause
endlocal & exit /b 1

:deps_missing
echo   [ERR] Missing Python packages: %MISS%
echo.
if not exist "bridge\requirements.txt" goto :deps_no_req
echo   Run manually:
echo   "%PY_EXE%" -m pip install -r "bridge\requirements.txt"
echo   Or with user flag / mirror:
echo   "%PY_EXE%" -m pip install --user -r "bridge\requirements.txt"
echo   "%PY_EXE%" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r "bridge\requirements.txt"
goto :deps_footer

:deps_no_req
echo   Run manually:
echo   "%PY_EXE%" -m pip install %MISS%

:deps_footer
echo   If pip is missing:
echo   "%PY_EXE%" -m ensurepip --upgrade
echo.
pause
endlocal & exit /b 1
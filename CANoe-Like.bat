@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul 2>nul
set "PYTHONUTF8=1"
set "PAGE_URL=http://127.0.0.1:8766/"
set "BROWSER_FLAG=--open-browser"
set "CHECK_ONLY="
set "UPDATE_FLAG="
set "USE_LOCAL="
set "WORKDIR_SET="
set "EXIT_CODE=1"
rem Run from a temporary copy so the auto-updater can safely replace this
rem script itself (cmd reads a running .bat by byte offset).
if defined CANOE_LAUNCHER_HOME goto :bootstrap_done
set "CANOE_LAUNCHER_HOME=%~dp0"
set "CANOE_LAUNCHER_TMP=%TEMP%\CANoe-Like-launcher-%RANDOM%%RANDOM%.bat"
copy /y "%~f0" "%CANOE_LAUNCHER_TMP%" >nul 2>nul
if errorlevel 1 goto :bootstrap_no_tmp
if not exist "%CANOE_LAUNCHER_TMP%" goto :bootstrap_no_tmp
call "%CANOE_LAUNCHER_TMP%" %*
set "EXIT_CODE=%ERRORLEVEL%"
del "%CANOE_LAUNCHER_TMP%" >nul 2>nul
exit /b %EXIT_CODE%
:bootstrap_no_tmp
rem Cannot stage a temp copy: skip auto-update rather than risk the script.
set "UPDATE_FLAG=--no-update"
:bootstrap_done

:parse_args
if "%~1"=="" goto :args_ready
if /i "%~1"=="--online" (
    set "PAGE_URL=https://canoe-like.pages.dev/"
    shift
    goto :parse_args
)
if /i "%~1"=="--local" (
    set "USE_LOCAL=1"
    shift
    goto :parse_args
)
if /i "%~1"=="--no-browser" (
    set "BROWSER_FLAG="
    shift
    goto :parse_args
)
if /i "%~1"=="--no-update" (
    set "UPDATE_FLAG=--no-update"
    shift
    goto :parse_args
)
if /i "%~1"=="--check" (
    set "CHECK_ONLY=1"
    shift
    goto :parse_args
)
if /i "%~1"=="--help" goto :help
echo   [ERR] Unknown option.
call :usage
goto :finish

:args_ready
pushd "%CANOE_LAUNCHER_HOME%" >nul 2>nul
if errorlevel 1 goto :bad_dir
set "WORKDIR_SET=1"
title CANoe Like Bridge
echo.
echo   CANoe Like - Local CAN Bridge
echo   ----------------------------------------------------
if not exist "bridge\manager.py" goto :no_unzip
if not exist "bridge\can_bridge.py" goto :no_unzip
if not exist "bridge\launcher_check.py" goto :no_unzip
if not exist "bridge\periodic_tx.py" goto :no_unzip
if not exist "bridge\bitrate.py" goto :no_unzip
if not exist "bridge\self_update.py" goto :no_unzip
if "%PAGE_URL%"=="http://127.0.0.1:8766/" (
    if not exist "app\index.html" if not exist "index.html" goto :no_local_page
)

set "PY_EXE="
set "PY_FALLBACK="
set "PY_OLD="
set "PY_CANDIDATE=%CD%\.venv\Scripts\python.exe"
call :try_py
if defined PY_EXE goto :py_discovered
set "PY_CANDIDATE=%CD%\venv\Scripts\python.exe"
call :try_py
if defined PY_EXE goto :py_discovered
if defined VIRTUAL_ENV (
    set "PY_CANDIDATE=%VIRTUAL_ENV%\Scripts\python.exe"
    call :try_py
)
if defined PY_EXE goto :py_discovered

for /f "delims=" %%P in ('where.exe $PATH:python.exe 2^>nul') do (
    set "PY_CANDIDATE=%%P"
    call :try_py
)
if defined PY_EXE goto :py_discovered
for /f "delims=" %%P in ('py.exe -3 -c "import sys; print(sys.executable)" 2^>nul') do (
    set "PY_CANDIDATE=%%P"
    call :try_py
)
if defined PY_EXE goto :py_discovered

for %%V in (314 313 312 311 310 39) do (
    set "PY_CANDIDATE=%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
    call :try_py
    set "PY_CANDIDATE=%ProgramFiles%\Python%%V\python.exe"
    call :try_py
)
if defined PY_EXE goto :py_discovered
if defined PY_FALLBACK goto :py_discovered
if defined PY_OLD goto :old_python
goto :no_python

:py_discovered
rem Full auto-update (page + bridge) before anything starts. The updater
rem itself runs from a temp copy so it can replace bridge\self_update.py.
if defined CHECK_ONLY goto :update_done
if defined UPDATE_FLAG set "CANOE_NO_UPDATE=1"
set "UPDATE_PY=%PY_EXE%"
if not defined UPDATE_PY set "UPDATE_PY=%PY_FALLBACK%"
if not defined UPDATE_PY goto :no_python
set "UPDATE_TMP=%TEMP%\CANoe-Like-self-update-%RANDOM%%RANDOM%.py"
copy /y "bridge\self_update.py" "%UPDATE_TMP%" >nul 2>nul
if errorlevel 1 goto :no_update_tmp
if not exist "%UPDATE_TMP%" goto :no_update_tmp
"%UPDATE_PY%" -X utf8 -B "%UPDATE_TMP%" --root "%CD%"
set "UPDATE_CODE=%ERRORLEVEL%"
del "%UPDATE_TMP%" >nul 2>nul
if "%UPDATE_CODE%"=="11" goto :fail
if "%UPDATE_CODE%"=="10" goto :reexec_updated
if not "%UPDATE_CODE%"=="0" goto :invalid_package
:update_done
if not defined PY_EXE goto :deps_missing
:py_ready
if defined CHECK_ONLY (
    "%PY_EXE%" -X utf8 -B "bridge\launcher_check.py" --report
    if errorlevel 1 goto :deps_missing
    set "EXIT_CODE=0"
    goto :finish
)
rem First launch creates the icon shortcut beside this script; silent on failure.
"%PY_EXE%" -X utf8 -B "bridge\launcher_shortcut.py" --root "%CD%" >nul 2>nul
echo.
echo   [RUN] Starting the bridge manager on 127.0.0.1:8766.
echo         Close this window or press Ctrl+C to stop.
if defined BROWSER_FLAG echo         The page opens after the port is ready.
"%PY_EXE%" -X utf8 -B "bridge\manager.py" %BROWSER_FLAG% %UPDATE_FLAG% --page-url "%PAGE_URL%"
set "EXIT_CODE=%ERRORLEVEL%"
if "%EXIT_CODE%"=="0" goto :finish
echo.
echo   [ERR] Bridge exited with code %EXIT_CODE%. Check the error above (for example, port 8766 is in use).
goto :fail

:reexec_updated
set "CANOE_SKIP_UPDATE_ONCE=1"
call "%CANOE_LAUNCHER_HOME%CANoe-Like.bat" %*
set "EXIT_CODE=%ERRORLEVEL%"
goto :finish

:try_py
if defined PY_EXE exit /b 0
if not defined PY_CANDIDATE exit /b 0
if /i "%PY_CANDIDATE%"=="%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe" exit /b 0
if not exist "%PY_CANDIDATE%" exit /b 0
"%PY_CANDIDATE%" -X utf8 -B "bridge\launcher_check.py" --probe >nul 2>nul
if errorlevel 4 exit /b 0
if errorlevel 3 (
    if not defined PY_FALLBACK set "PY_FALLBACK=%PY_CANDIDATE%"
    exit /b 0
)
if errorlevel 2 (
    if not defined PY_OLD set "PY_OLD=%PY_CANDIDATE%"
    exit /b 0
)
if errorlevel 1 exit /b 0
set "PY_EXE=%PY_CANDIDATE%"
if not defined PY_FALLBACK set "PY_FALLBACK=%PY_CANDIDATE%"
exit /b 0

:deps_missing
echo.
echo   [ERR] No compatible interpreter with all bridge dependencies could be started.
"%PY_FALLBACK%" -X utf8 -B "bridge\launcher_check.py" --report
if not exist "bridge\requirements.txt" goto :deps_inline
echo   If packages are missing, run this in the extracted folder:
echo   "%PY_FALLBACK%" -m pip install -r "bridge\requirements.txt"
goto :deps_footer
:deps_inline
echo   If packages are missing, run: "%PY_FALLBACK%" -m pip install python-can websockets
:deps_footer
echo   If pip is missing: "%PY_FALLBACK%" -m ensurepip --upgrade
echo   If packages already exist, see the import error above before reinstalling.
goto :fail

:bad_dir
echo   [ERR] Cannot open the launcher folder. Extract the archive to an accessible folder first.
goto :fail
:no_update_tmp
echo   [ERR] Cannot stage the package check. Check TEMP space and permissions, then retry.
goto :fail
:no_local_page
echo   [ERR] --local requires index.html in the app folder.
:no_unzip
:invalid_package
echo   [ERR] Incomplete or unverified package. Keep the old folder, user data and update logs.
echo         Extract the entire official ZIP into a NEW folder and run its CANoe-Like.bat.
goto :fail
:no_python
echo   [ERR] Python 3.9 or newer not found. Python 3.12 x64 is recommended.
echo         Install from https://www.python.org/downloads/windows/ and enable Add Python to PATH.
goto :fail
:old_python
echo   [ERR] Python 3.9 or newer is required. Found: "%PY_OLD%"
goto :fail
:help
call :usage
set "EXIT_CODE=0"
goto :finish
:usage
echo   CANoe-Like.bat [--online] [--local] [--no-browser] [--no-update] [--check]
echo     (default)      Open the bundled local page with every feature, including recording.
echo     --online       Open the online page instead (recording unavailable there).
echo     --local        Same as the default; kept for compatibility.
echo     --no-browser   Start the manager without opening a browser.
echo     --no-update    Skip network updates only. Use a verified, fully extracted copy.
echo     --check        Check files and Python only; open no browser or port.
exit /b 0
:fail
if not defined CHECK_ONLY pause
:finish
if defined WORKDIR_SET popd
endlocal & exit /b %EXIT_CODE%

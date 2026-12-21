@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "REC_PY="
if exist "%~dp0.venv\Scripts\python.exe" set "REC_PY=%~dp0.venv\Scripts\python.exe"
if not defined REC_PY if exist "%~dp0venv\Scripts\python.exe" set "REC_PY=%~dp0venv\Scripts\python.exe"
if not defined REC_PY for /f "delims=" %%P in ('%SystemRoot%\System32\where.exe $PATH:python.exe 2^>nul') do if not defined REC_PY if /i not "%%P"=="%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe" set "REC_PY=%%P"
if not defined REC_PY (
    echo Use an installed Python 3.10+ with websockets. See SESSION_ASC.md.
    pause
    exit /b 1
)
"%REC_PY%" -I -B "%~dp0bridge\manager.py" --record-console --demo-only --open-browser
set "RESULT=%errorlevel%"
pause
exit /b %RESULT%

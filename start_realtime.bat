@echo off
chcp 65001 >nul 2>nul
setlocal
cd /d "%~dp0"
title CANoe Like - 桥接启动

echo.
echo   CANoe Like  -  本机 CAN 桥接程序
echo   ----------------------------------------------------
echo.

rem ========== 1) 文件是不是解压完整 ==========
if not exist "bridge\manager.py"    goto :no_unzip
if not exist "bridge\can_bridge.py" goto :no_unzip

rem ========== 2) 找 Python 3（先查常见安装路径） ==========
set "PY="
call :try "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
call :try "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
call :try "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
call :try "%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
call :try "%LOCALAPPDATA%\Programs\Python\Python39\python.exe"
call :try "%ProgramFiles%\Python313\python.exe"
call :try "%ProgramFiles%\Python312\python.exe"
call :try "%ProgramFiles%\Python311\python.exe"
call :try "%ProgramFiles%\Python310\python.exe"
if defined PY goto :py_ok
call :from_path
if defined PY goto :py_ok
call :from_launcher
if not defined PY goto :no_python

:py_ok
rem 确认是 Python 3.9+（不用 for /f 取版本：cmd 会剥掉命令开头的引号）
%PY% -c "import sys; sys.exit(0 if sys.version_info[0]==3 and sys.version_info[1] in range(9,20) else 1)" >nul 2>nul
if errorlevel 1 goto :old_python
echo   [检查] Python 就绪：%PY%

rem ========== 3) 检查依赖库（缺哪个报哪个） ==========
set "MISS="
%PY% -c "import can" >nul 2>nul
if errorlevel 1 set "MISS=python-can"
%PY% -c "import websockets" >nul 2>nul
if errorlevel 1 set "MISS=%MISS% websockets"

if not defined MISS goto :deps_ready
goto :deps_missing

:deps_ready
echo   [检查] 依赖就绪：python-can / websockets
echo.
echo   [启动] 管理器监听 127.0.0.1:8766，并打开 https://canoe-like.pages.dev/
echo          关闭本窗口（或 Ctrl+C）即停止桥接
echo.
"%PY%" "bridge\manager.py" --open-browser --page-url https://canoe-like.pages.dev/
exit /b 0

rem ============================================================
rem  辅助分支
rem ============================================================

:try
rem %1 = python.exe 完整路径；只有真能跑起来才采用
if defined PY exit /b 0
if not exist "%~1" exit /b 0
"%~1" -c "import sys" >nul 2>nul
if errorlevel 1 exit /b 0
set PY="%~1"
exit /b 0

:from_path
for /f "delims=" %%P in ('where python 2^>nul') do (
  echo %%P | findstr /i "WindowsApps" >nul
  if errorlevel 1 if not defined PY (
    "%%P" -c "import sys" >nul 2>nul
    if not errorlevel 1 set PY="%%P"
  )
)
exit /b 0

:from_launcher
py -3 -c "import sys" >nul 2>nul
if not errorlevel 1 set "PY=py -3"
exit /b 0

:no_unzip
echo   [错误] 找不到 bridge\manager.py —— 桥接程序没有解压完整
echo.
echo          请先把 bridge.zip 完整解压到一个文件夹，再双击本文件；
echo          不要在压缩包的预览窗口里直接双击。
echo.
pause
exit /b 1

:no_python
echo   [错误] 没找到 Python（或者装了但没加到 PATH）
echo.
echo   怎么装：
echo     1^) 打开 https://www.python.org/downloads/windows/
echo     2^) 下载 "Windows installer (64-bit)"，安装第一屏务必勾选
echo         [x] Add python.exe to PATH
echo     3^) 装完关掉本窗口，重新双击 start_realtime.bat
echo.
echo   已经装了但不在默认目录：用记事本打开本文件，把下面这行
echo         set "PY=%%LOCALAPPDATA%%\Programs\Python\Python312\python.exe"
echo   改成你自己的 python.exe 路径（保留两侧引号）。
echo.
pause
exit /b 1

:old_python
echo   [错误] Python 版本太低（需要 3.9 以上，建议 3.12）
echo          当前：%PY%
echo          请安装新版后重新双击本文件。
echo.
pause
exit /b 1

:deps_missing
echo   [错误] 缺少 Python 库：%MISS%
echo.
echo   本脚本不会自动安装，请复制下面整行手动执行（需要联网）：
echo.
echo         %PY% -m pip install -r "bridge\requirements.txt"
echo.
echo   安装时提示权限不足（Permission denied / Access is denied），改用用户级安装：
echo         %PY% -m pip install --user -r "bridge\requirements.txt"
echo.
echo   网络慢或超时，加国内镜像：
echo         %PY% -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r "bridge\requirements.txt"
echo.
echo   如果提示 No module named pip，先执行：
echo         %PY% -m ensurepip --upgrade
echo.
echo   装完关掉本窗口，重新双击 start_realtime.bat。
echo.
pause
exit /b 1

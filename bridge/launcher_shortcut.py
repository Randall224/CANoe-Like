#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""首次启动时在工具根目录生成带网页图标的启动快捷方式。

.bat 本身在 Windows 里改不了图标，所以随包带一份网页同款 .ico，
第一次双击 CANoe-Like.bat 时在这里生成「CANoe Like.lnk」指向 bat
并挂上图标，之后双击快捷方式即可。生成失败静默跳过，绝不阻塞启动；
用户删掉快捷方式后不反复重建（状态文件记着已生成过），
整个文件夹搬家后路径变了会自动按新路径重建。
"""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

SHORTCUT_NAME = "CANoe Like.lnk"
ICON_REL = Path("app") / "CANoe-Like.ico"
STATE_NAME = ".shortcut-state.json"


def _ps_quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def _create_via_powershell(shortcut, target, icon, workdir):
    script = (
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut(%s); "
        "$s.TargetPath = %s; $s.WorkingDirectory = %s; "
        "$s.IconLocation = %s; $s.Description = 'CANoe Like'; $s.Save()"
        % (_ps_quote(shortcut), _ps_quote(target), _ps_quote(workdir),
           _ps_quote(str(icon) + ",0")))
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    return result.returncode == 0 and Path(shortcut).is_file()


def ensure_shortcut(root, platform=None, creator=None):
    """需要时生成快捷方式；返回是否已就绪。任何失败都返回 False 不抛错。"""
    root = Path(root).resolve()
    if (platform or sys.platform) != "win32":
        return False
    target = root / "CANoe-Like.bat"
    icon = root / ICON_REL
    shortcut = root / SHORTCUT_NAME
    if not target.is_file() or not icon.is_file():
        return False
    state_path = root / STATE_NAME
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    if state.get("root") == str(root):
        # 已为当前路径生成过：快捷方式在就用，不在说明用户删了，不重建。
        return shortcut.is_file()
    try:
        ok = (creator or _create_via_powershell)(shortcut, target, icon, root)
    except Exception:
        ok = False
    if ok:
        try:
            state_path.write_text(
                json.dumps({"root": str(root)}, ensure_ascii=False),
                encoding="utf-8")
        except OSError:
            pass
    return ok


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".")
    args = parser.parse_args(argv)
    try:
        ensure_shortcut(args.root)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

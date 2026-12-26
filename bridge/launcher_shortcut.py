#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Create a Windows shortcut once per install path. Failure never blocks startup."""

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
    """Return whether the shortcut is available."""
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
        # Respect a user-deleted shortcut at the same path.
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

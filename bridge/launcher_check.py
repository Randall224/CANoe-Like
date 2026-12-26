"""Standard-library-only diagnostics shared by each Windows Python candidate."""

import argparse
import importlib
import platform
import struct
import sys


def probe(load=None):
    if load is None:
        load = importlib.import_module
    errors = []
    for name, module in (("python-can", "can"), ("websockets", "websockets")):
        try:
            load(module)
        except Exception as exc:
            errors.append((name, type(exc).__name__, str(exc)))
    return errors


def main():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--probe", action="store_true")
    mode.add_argument("--report", action="store_true")
    args = parser.parse_args()

    bits = struct.calcsize("P") * 8
    if args.report:
        print("  [INFO] Python executable: {}".format(sys.executable))
        print("  [INFO] Python {} ({}-bit, {})".format(platform.python_version(), bits, platform.machine()))
    if sys.version_info < (3, 9):
        if args.report:
            print("  [ERR] Python 3.9 or newer is required.")
        return 2

    errors = probe()
    if args.report:
        for name, kind, detail in errors:
            print("  [ERR] {}: {}: {}".format(name, kind, detail))
        if not errors:
            print("  [OK] Core dependencies: python-can, websockets")
        if sys.platform == "win32" and (bits != 64 or platform.machine().lower() not in ("amd64", "x86_64")):
            print("  [WARN] Bundled PCANBasic.dll is x64; for PCAN use x64 Python or a compatible vendor library.")
        try:
            importlib.import_module("serial")
        except Exception:
            print("  [WARN] Optional pyserial is unavailable (needed for SLCAN serial adapters).")
    return 3 if errors else 0


if __name__ == "__main__":
    sys.exit(main())

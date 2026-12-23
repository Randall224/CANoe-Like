"""Build or verify the distributable Windows CANoe-Like bridge ZIP."""
import argparse
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "index.html", "app.js", "live.js", "style.css", "graphics.js", "parsers.js", "clp.js",
    "start_recording.bat", "SESSION_ASC.md",
    "bridge/record_console.py",
    "bridge/asc_record.py",
    "bridge/win_record_store.py",
    "bridge/bitrate.py",
    "bridge/PCANBasic.dll",
    "bridge/can_bridge.py",
    "bridge/driver_errors.py",
    "bridge/launcher_check.py",
    "bridge/manager.py",
    "bridge/periodic_tx.py",
    "bridge/requirements.txt",
    "start_realtime.bat",
)


def payload(name):
    data = (ROOT / name).read_bytes()
    if name.endswith(".bat"):
        if data.startswith(b"\xef\xbb\xbf"):
            raise ValueError(f"{name} must be saved without a UTF-8 BOM")
        data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        data = data.rstrip(b"\n").replace(b"\n", b"\r\n") + b"\r\n"
    return data


def verify(path):
    with zipfile.ZipFile(path) as archive:
        if sorted(archive.namelist()) != sorted(FILES):
            raise ValueError("Unexpected or missing ZIP entries")
        faulty = archive.testzip()
        if faulty:
            raise ValueError(f"Corrupt ZIP entry: {faulty}")
        for name in FILES:
            if archive.read(name) != payload(name):
                raise ValueError(f"Outdated or incorrectly encoded ZIP entry: {name}")


def build(path):
    # Stage the file beside the destination; never replace the published ZIP with a partial write.
    tmp = path.with_name(path.name + ".tmp")
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name in FILES:
                info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                info.create_system = 0
                info.external_attr = 0x20
                archive.writestr(info, payload(name), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        verify(tmp)
        tmp.replace(path)
    finally:
        if tmp.exists():
            tmp.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the archive without replacing it")
    parser.add_argument("--output", type=Path, default=ROOT / "bridge.zip")
    args = parser.parse_args()
    if args.check:
        verify(args.output)
    else:
        build(args.output)
    print(f"OK: {args.output}")


if __name__ == "__main__":
    main()

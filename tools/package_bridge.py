"""Build or verify the distributable Windows CANoe-Like bridge ZIP."""
import argparse
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]
# (source in repo, path inside the ZIP): the extracted package is grouped by
# purpose -- app/ page, bridge/ service, docs/ notes, one launcher at top.
FILES = (
    ("index.html", "app/index.html"),
    ("app.js", "app/app.js"),
    ("live.js", "app/live.js"),
    ("style.css", "app/style.css"),
    ("graphics.js", "app/graphics.js"),
    ("parsers.js", "app/parsers.js"),
    ("clp.js", "app/clp.js"),
    ("SESSION_ASC.md", "docs/SESSION_ASC.md"),
    ("bridge/record_console.py", "bridge/record_console.py"),
    ("bridge/asc_record.py", "bridge/asc_record.py"),
    ("bridge/win_record_store.py", "bridge/win_record_store.py"),
    ("bridge/bitrate.py", "bridge/bitrate.py"),
    ("bridge/PCANBasic.dll", "bridge/PCANBasic.dll"),
    ("bridge/can_bridge.py", "bridge/can_bridge.py"),
    ("bridge/driver_errors.py", "bridge/driver_errors.py"),
    ("bridge/launcher_check.py", "bridge/launcher_check.py"),
    ("bridge/manager.py", "bridge/manager.py"),
    ("bridge/page_sync.py", "bridge/page_sync.py"),
    ("bridge/periodic_tx.py", "bridge/periodic_tx.py"),
    ("bridge/requirements.txt", "bridge/requirements.txt"),
    ("bridge/self_update.py", "bridge/self_update.py"),
    ("CANoe-Like.bat", "CANoe-Like.bat"),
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
        if sorted(archive.namelist()) != sorted(arc for _, arc in FILES):
            raise ValueError("Unexpected or missing ZIP entries")
        faulty = archive.testzip()
        if faulty:
            raise ValueError(f"Corrupt ZIP entry: {faulty}")
        for source, arc in FILES:
            if archive.read(arc) != payload(source):
                raise ValueError(f"Outdated or incorrectly encoded ZIP entry: {arc}")


def build(path):
    # Stage the file beside the destination; never replace the published ZIP with a partial write.
    tmp = path.with_name(path.name + ".tmp")
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for source, name in FILES:
                info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                info.create_system = 0
                info.external_attr = 0x20
                archive.writestr(info, payload(source), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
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

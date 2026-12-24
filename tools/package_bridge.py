"""Build or verify the distributable Windows CANoe-Like bridge ZIP."""
import argparse
import hashlib
import json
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


def package_version():
    """版本号由包内容哈希自动生成：任一文件变化版本号即变化，无需人手维护。"""
    digest = hashlib.sha256()
    for source, arc in FILES:
        digest.update(arc.encode())
        digest.update(b"\0")
        digest.update(payload(source))
        digest.update(b"\0")
    return "build-" + digest.hexdigest()[:12]


def version_entry():
    return (json.dumps({"version": package_version()}, ensure_ascii=False)
            + "\n").encode("utf-8")


def verify(path):
    with zipfile.ZipFile(path) as archive:
        expected = sorted([arc for _, arc in FILES] + ["version.json"])
        if sorted(archive.namelist()) != expected:
            raise ValueError("Unexpected or missing ZIP entries")
        faulty = archive.testzip()
        if faulty:
            raise ValueError(f"Corrupt ZIP entry: {faulty}")
        for source, arc in FILES:
            if archive.read(arc) != payload(source):
                raise ValueError(f"Outdated or incorrectly encoded ZIP entry: {arc}")
        if archive.read("version.json") != version_entry():
            raise ValueError("Outdated version.json entry")
    # 站点根目录的 version.json 供启动检查：版本号 + zip 校验信息
    site_version = ROOT / "version.json"
    if site_version.is_file():
        info = json.loads(site_version.read_text(encoding="utf-8"))
        data = Path(path).read_bytes()
        if (info.get("version") != package_version()
                or info.get("zip_sha256") != hashlib.sha256(data).hexdigest()
                or info.get("zip_size") != len(data)):
            raise ValueError("Outdated site version.json; rebuild the package")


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
            info = zipfile.ZipInfo("version.json", date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 0
            info.external_attr = 0x20
            archive.writestr(info, version_entry(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        tmp.replace(path)
        data = path.read_bytes()
        site_info = {"version": package_version(),
                     "zip_sha256": hashlib.sha256(data).hexdigest(),
                     "zip_size": len(data)}
        (ROOT / "version.json").write_text(
            json.dumps(site_info, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")
        verify(path)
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

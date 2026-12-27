"""Build or verify the distributable Windows CANoe-Like bridge ZIP."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import struct
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
# (source in repo, path inside the ZIP): the extracted package is grouped by
# purpose -- app/ page, bridge/ service, docs/ notes, one launcher at top.
FILES = (
    ("index.html", "app/index.html"),
    ("lang-en.js", "app/lang-en.js"),
    ("lang-zh-CN.js", "app/lang-zh-CN.js"),
    ("i18n.js", "app/i18n.js"),
    ("app.js", "app/app.js"),
    ("live.js", "app/live.js"),
    ("style.css", "app/style.css"),
    ("graphics.js", "app/graphics.js"),
    ("parsers.js", "app/parsers.js"),
    ("clp.js", "app/clp.js"),
    ("@icon", "app/CANoe-Like.ico"),  # generated below, no binary in repo
    ("SESSION_ASC.md", "docs/SESSION_ASC.md"),
    ("SESSION_ASC.zh-CN.md", "docs/SESSION_ASC.zh-CN.md"),
    ("bridge/record_console.py", "bridge/record_console.py"),
    ("bridge/asc_record.py", "bridge/asc_record.py"),
    ("bridge/win_record_store.py", "bridge/win_record_store.py"),
    ("bridge/bitrate.py", "bridge/bitrate.py"),
    ("bridge/PCANBasic.dll", "bridge/PCANBasic.dll"),
    ("bridge/can_bridge.py", "bridge/can_bridge.py"),
    ("bridge/driver_errors.py", "bridge/driver_errors.py"),
    ("bridge/launcher_check.py", "bridge/launcher_check.py"),
    ("bridge/launcher_shortcut.py", "bridge/launcher_shortcut.py"),
    ("bridge/manager.py", "bridge/manager.py"),
    ("bridge/periodic_tx.py", "bridge/periodic_tx.py"),
    ("bridge/requirements.txt", "bridge/requirements.txt"),
    ("bridge/self_update.py", "bridge/self_update.py"),
    ("CANoe-Like.bat", "CANoe-Like.bat"),
)


def _png_rgba(size, rows):
    """Minimal deterministic RGBA PNG encoder (stdlib only)."""
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))
    raw = b"".join(b"\x00" + row for row in rows)
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


def _icon_png(size):
    """网页同款图标：蓝渐变圆角方块 + 白色波形（与 index.html favicon 一致）。"""
    scale = size / 24.0
    radius = 6.5 * scale
    half = size / 2.0
    points = [(x * scale, y * scale) for x, y in
              ((4.8, 12), (9.0, 12), (10.7, 7), (13.2, 17), (14.9, 12), (19.2, 12))]
    line_half = 0.95 * scale
    stops = ((0.0, (58, 160, 239)), (0.55, (20, 121, 207)), (1.0, (10, 93, 168)))

    def gradient(t):
        for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
            if t <= t1:
                f = (t - t0) / (t1 - t0)
                return tuple(round(c0[i] + (c1[i] - c0[i]) * f) for i in range(3))
        return stops[-1][1]

    def seg_dist(px, py, a, b):
        ax, ay = a; bx, by = b
        dx, dy = bx - ax, by - ay
        t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - (ax + t * dx), py - (ay + t * dy))

    rows = []
    for y in range(size):
        row = bytearray()
        base = gradient(y / max(1, size - 1))
        for x in range(size):
            px, py = x + 0.5, y + 0.5
            # rounded-rect signed distance for antialiased corners
            qx = abs(px - half) - (half - radius)
            qy = abs(py - half) - (half - radius)
            sdf = math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - radius
            alpha = max(0.0, min(1.0, 0.5 - sdf))
            if alpha <= 0:
                row += b"\x00\x00\x00\x00"
                continue
            dist = min(seg_dist(px, py, a, b) for a, b in zip(points, points[1:]))
            cover = max(0.0, min(1.0, line_half - dist + 0.5))
            rgb = tuple(round(base[i] + (255 - base[i]) * cover) for i in range(3))
            row += bytes((*rgb, round(alpha * 255)))
        rows.append(bytes(row))
    return _png_rgba(size, rows)


def icon_payload():
    """多尺寸 ICO（PNG 内嵌），供启动快捷方式挂网页同款图标。"""
    sizes = (16, 32, 48, 256)
    images = [_icon_png(size) for size in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = len(header) + 16 * len(sizes)
    entries = b""
    for size, image in zip(sizes, images):
        entries += struct.pack(
            "<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset)
        offset += len(image)
    return header + entries + b"".join(images)


def payload(name):
    if name == "@icon":
        return icon_payload()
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
    return (json.dumps({"version": package_version(), "files": [arc for _, arc in FILES]}, ensure_ascii=False)
            + "\n").encode("utf-8")


def verify(path):
    with zipfile.ZipFile(path) as archive:
        expected = sorted([arc for _, arc in FILES] + ["bridge/version.json"])
        if sorted(archive.namelist()) != expected:
            raise ValueError("Unexpected or missing ZIP entries")
        faulty = archive.testzip()
        if faulty:
            raise ValueError(f"Corrupt ZIP entry: {faulty}")
        for source, arc in FILES:
            if archive.read(arc) != payload(source):
                raise ValueError(f"Outdated or incorrectly encoded ZIP entry: {arc}")
        if archive.read("bridge/version.json") != version_entry():
            raise ValueError("Outdated bridge/version.json entry")
    # 站点根目录的 version.json 供启动检查：版本号 + zip 校验信息
    site_version = ROOT / "version.json"
    if Path(path).resolve() == (ROOT / "bridge.zip").resolve() and not site_version.is_file():
        raise ValueError("Missing site version.json; rebuild the package")
    if site_version.is_file() and Path(path).resolve() == (ROOT / "bridge.zip").resolve():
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
            # zip 内版本文件放 bridge/：旧更新器白名单只认 bat+app/bridge/docs
            info = zipfile.ZipInfo("bridge/version.json", date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 0
            info.external_attr = 0x20
            archive.writestr(info, version_entry(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        tmp.replace(path)
        data = path.read_bytes()
        site_info = {"version": package_version(),
                     "zip_sha256": hashlib.sha256(data).hexdigest(),
                     "zip_size": len(data)}
        # Only the published package updates the repo version.json;
        # test builds to a temp output must not rewrite it.
        if path.resolve() == (ROOT / "bridge.zip").resolve():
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

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动时把整个工具包（含 bridge 本身）自动同步到官方最新版。

启动只拉官方站点的小版本文件 version.json 比对版本号：一致且关键文件齐全时
直接启动；不一致或缺关键文件时下载 bridge.zip，校验哈希/条目白名单/关键文件后同步增删改。
只管理包内已知路径，用户自己的文件（DBC、日志、配置等）保留不动；
只删除上一版包清单里有、新版没有的文件。替换前备份并写日志，
备份完成后替换失败则回退旧版；离线或校验不过直接用现有版本，不影响启动。

由 CANoe-Like.bat 在 bridge 正式启动前调用（更新器与 bat 都从临时副本
运行，替换自身文件不会被 Windows 文件锁挡住）。退出码 10 表示已更新，
bat 随即用新版脚本重新启动；退出码 11 要求暂停启动，避免使用混合版本。
"""

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import urlparse

OFFICIAL_ORIGIN = "https://canoe-like.pages.dev"
ZIP_PATH = "/bridge.zip"
VERSION_PATH = "/version.json"
VERSION_NAME = "bridge/version.json"  # zip 内位置须在旧更新器白名单内（bridge/），根目录 version.json 会被旧版拒绝
STATE_NAME = ".update-state.json"
LOCK_NAME = ".update-lock"
JOURNAL_NAME = ".update-journal.json"
MAX_ZIP_BYTES = 8 * 1024 * 1024
MAX_ENTRIES = 200
MAX_ENTRY_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024
REQUIRED = ("CANoe-Like.bat", "bridge/version.json", "app/index.html", "bridge/manager.py",
            "bridge/can_bridge.py", "bridge/self_update.py",
            "app/CANoe-Like.ico", "bridge/launcher_shortcut.py",
            "app/app.js", "app/clp.js", "app/graphics.js", "app/live.js",
            "app/parsers.js", "app/style.css")
_ENTRY_RE = re.compile(r"^(CANoe-Like\.bat|(app|bridge|docs)/[A-Za-z0-9_.\-]+"
                       r"(/[A-Za-z0-9_.\-]+)*)$")
# 首次更新时上一版包的清单（之后以 .update-state.json 记录的清单为准），
# 删除只发生在这个清单与新包的差集里，用户文件永远不在删除范围。
BASELINE_FILES = (
    "CANoe-Like.bat",
    "app/app.js", "app/clp.js", "app/graphics.js", "app/index.html",
    "app/live.js", "app/parsers.js", "app/style.css", "app/CANoe-Like.ico",
    "bridge/PCANBasic.dll", "bridge/asc_record.py", "bridge/bitrate.py",
    "bridge/can_bridge.py", "bridge/driver_errors.py",
    "bridge/launcher_check.py", "bridge/launcher_shortcut.py",
    "bridge/manager.py", "bridge/page_sync.py",
    "bridge/periodic_tx.py", "bridge/record_console.py",
    "bridge/requirements.txt", "bridge/self_update.py", "bridge/version.json",
    "version.json",  # 已装中间版的根目录残留，更新时清掉
    "bridge/win_record_store.py",
    "docs/SESSION_ASC.md",
)


class UpdateError(Exception):
    pass


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _read_json(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_json_atomic(path, data):
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


class _SameHostRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urlparse(req.full_url), urlparse(newurl)
        if new.scheme != "https" or new.hostname != old.hostname:
            raise UpdateError("重定向到非官方地址")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch(method, url, headers, timeout):
    """默认抓取：只允许 https 官方域名。返回 (status, headers小写, body, final_url)。"""
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != urlparse(OFFICIAL_ORIGIN).hostname:
        raise UpdateError("只允许从官方站点更新")
    req = urllib.request.Request(url, method=method, headers=dict(headers, **{
        "User-Agent": "CANoeLike-SelfUpdate/1",
        "Accept-Encoding": "identity",
    }))
    opener = urllib.request.build_opener(_SameHostRedirect())
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = b"" if method == "HEAD" else resp.read(MAX_ZIP_BYTES + 1)
            return (resp.status,
                    {k.lower(): v for k, v in resp.headers.items()},
                    body, resp.geturl())
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            return 304, {k.lower(): v for k, v in exc.headers.items()}, b"", url
        raise UpdateError("HTTP %d" % exc.code)


def _check_final_url(final_url, origin):
    final = urlparse(final_url)
    if final.scheme != "https" or final.hostname != urlparse(origin).hostname:
        raise UpdateError("来源不是官方站点")


def _validate_and_extract(body, stage):
    """校验 zip 并解压到 stage，返回排序后的文件清单。任一异常整批拒绝。"""
    if not 1024 <= len(body) <= MAX_ZIP_BYTES:
        raise UpdateError("更新包大小异常（%d 字节）" % len(body))
    try:
        archive = zipfile.ZipFile(io.BytesIO(body))
    except zipfile.BadZipFile:
        raise UpdateError("更新包不是有效 zip")
    with archive:
        infos = [i for i in archive.infolist() if not i.is_dir()]
        if not infos or len(infos) > MAX_ENTRIES:
            raise UpdateError("更新包条目数异常")
        names = []
        total = 0
        for info in infos:
            name = info.filename
            if (not _ENTRY_RE.match(name) or ".." in name.split("/")
                    or "\\" in name or name.startswith("/")):
                raise UpdateError("更新包含非法路径：%s" % name)
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise UpdateError("更新包含符号链接：%s" % name)
            if info.file_size > MAX_ENTRY_BYTES:
                raise UpdateError("更新包文件过大：%s" % name)
            total += info.file_size
            if total > MAX_TOTAL_BYTES:
                raise UpdateError("更新包解压总大小异常")
            names.append(name)
        if len(set(names)) != len(names):
            raise UpdateError("更新包含重复条目")
        for required in REQUIRED:
            if required not in names:
                raise UpdateError("更新包缺少关键文件：%s" % required)
        faulty = archive.testzip()
        if faulty:
            raise UpdateError("更新包损坏：%s" % faulty)
        for info in infos:
            target = stage / info.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(info.filename))
    # 关键内容再验一遍，避免把错误页面/残缺代码同步进来
    bat = (stage / "CANoe-Like.bat").read_bytes()
    if bat.startswith(b"\xef\xbb\xbf") or not bat.lstrip().lower().startswith(b"@echo off"):
        raise UpdateError("更新包启动脚本异常")
    index = (stage / "app/index.html").read_bytes().decode("utf-8", "replace").lower()
    if "canoe" not in index or "app.js" not in index:
        raise UpdateError("更新包页面异常")
    for py in sorted((stage / "bridge").glob("*.py")):
        try:
            compile(py.read_bytes(), py.name, "exec")
        except SyntaxError as exc:
            raise UpdateError("更新包代码语法错误：%s（%s）" % (py.name, exc))
    return sorted(names)


def _rollback(root, journal):
    """按日志回退：删掉新增文件，把备份的旧文件放回去。"""
    root = Path(root)
    backup = root / journal["backup"]
    restore = journal["replaced"] + journal["deleted"]
    if (not re.fullmatch(r"\.update-backup-[a-zA-Z0-9_-]+", journal["backup"])
            or any((".." in n.split("/") or not _ENTRY_RE.fullmatch(n)) and n != "version.json"
                   for n in restore + journal["added"])):
        raise UpdateError("更新日志路径无效")
    if not backup.is_dir() or not all((backup / name).is_file() for name in restore):
        raise UpdateError("备份不完整")
    for name in journal["added"]:
        (root / name).unlink(missing_ok=True)
    for name in restore:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".rollback-tmp")
        shutil.copyfile(backup / name, tmp)
        os.replace(tmp, target)
    (root / JOURNAL_NAME).unlink()
    shutil.rmtree(backup, ignore_errors=True)


def _recover(root):
    journal_path = Path(root) / JOURNAL_NAME
    if not journal_path.is_file():
        return False
    _rollback(root, _read_json(journal_path))
    return True


def _apply(root, stage, new_files, old_files):
    """把 stage 同步到 root：增、改、删（仅旧清单差集），失败自动回退。"""
    root = Path(root)
    new_set = set(new_files)
    deletions = [n for n in old_files if n not in new_set and (root / n).is_file()]
    additions = [n for n in new_files if not (root / n).is_file()]
    changed = [n for n in new_files
               if (root / n).is_file()
               and (root / n).read_bytes() != (stage / n).read_bytes()]
    if not deletions and not additions and not changed:
        return False
    backup = Path(tempfile.mkdtemp(prefix=".update-backup-", dir=str(root)))
    journal = {"backup": backup.name, "added": additions,
               "replaced": changed, "deleted": deletions}
    try:
        for name in changed + deletions:
            saved = backup / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, saved)
            if saved.read_bytes() != (root / name).read_bytes():
                raise UpdateError("备份校验失败：%s" % name)
        _write_json_atomic(root / JOURNAL_NAME, journal)
    except Exception:
        # No installed file has been modified. Never restore a partial backup.
        shutil.rmtree(backup, ignore_errors=True)
        raise
    try:
        for name in deletions:
            (root / name).unlink()
        for name in additions + changed:
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + ".update-tmp")
            shutil.copyfile(stage / name, tmp)
            os.replace(tmp, target)
        for name in new_files:
            if (root / name).read_bytes() != (stage / name).read_bytes():
                raise UpdateError("同步后校验不一致：%s" % name)
        # Removing the journal commits the update. Keep the backup until then.
        (root / JOURNAL_NAME).unlink()
    except Exception as exc:
        try:
            _rollback(root, journal)
        except Exception as rollback:
            raise UpdateError("替换失败（%s），回退失败（%s）" % (exc, rollback)) from rollback
        raise UpdateError("替换失败（%s），已回退现有版本" % exc) from exc
    shutil.rmtree(backup, ignore_errors=True)
    return True


def _is_package_layout(root):
    root = Path(root)
    return ((root / "app/index.html").is_file()
            and (root / "bridge/manager.py").is_file()
            and (root / "CANoe-Like.bat").is_file()
            and not (root / ".git").exists())


def _local_version(root, state):
    # 新版 bridge/version.json；中间版曾放根目录 version.json，一并兼容
    for name in (VERSION_NAME, "version.json"):
        version = _read_json(Path(root) / name).get("version")
        if isinstance(version, str) and version:
            return version
    version = state.get("version")
    return version if isinstance(version, str) and version else None


def update_package(root, timeout=2.5, download_timeout=10.0, fetcher=None, origin=OFFICIAL_ORIGIN):
    """按版本号检查并同步整个工具包。返回 (status, message)。

    启动只拉小版本文件比对：版本一致且关键文件齐全时不下载；
    否则下载 zip，校验 sha256/大小后同步。status: "updated" /
    "current" / "offline" 失败用现有版 / "skipped" 非解压包布局 / "busy" 或 "blocked" 暂停启动。
    fetcher 可注入：fetcher(method, url, headers, timeout) ->
    (status, headers小写, body, final_url)。
    """
    root = Path(root)
    if (root / ".git").exists():
        return "skipped", "非解压包目录，跳过自动更新"
    # Keep the inode stable. OS locks are released on process exit, even
    # after a crash, and cannot be stolen by a timeout during a slow copy.
    try:
        lock = (root / LOCK_NAME).open("a+b")
    except OSError as exc:
        return "blocked", "无法取得更新锁（%s），请检查目录权限" % exc
    with lock:
        try:
            lock.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # Previous updaters wrote their PID instead of holding a lock.
            info = os.fstat(lock.fileno())
            if info.st_size and time.time() - info.st_mtime <= 120:
                return "busy", "旧版更新锁占用，请稍后再启动"
        except OSError as exc:
            return "busy", "更新锁不可用（%s），请稍后再启动" % exc
        return _update_package_locked(root, timeout, download_timeout, fetcher, origin)


def _update_package_locked(root, timeout, download_timeout, fetcher, origin):
    try:
        recovered = _recover(root)
    except Exception as exc:
        return "blocked", "上次更新回退失败（%s），请关闭程序后重试，保留备份和更新日志" % exc
    prefix = "上次更新中断已回退；" if recovered else ""
    if not _is_package_layout(root):
        return "skipped", prefix + "非解压包目录，跳过自动更新"
    fetch = fetcher or _fetch
    state = _read_json(root / STATE_NAME)
    local = _local_version(root, state)
    # 版本检查短超时：已是最新/离线时快速放行不卡启动；
    # 真有新版下载 zip 时才给较长时限。
    deadline = time.monotonic() + timeout

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise UpdateError("更新超时")
        return left

    try:
        status, _headers, body, final_url = fetch(
            "GET", origin.rstrip("/") + VERSION_PATH, {}, remaining())
        _check_final_url(final_url, origin)
        if status != 200:
            raise UpdateError("版本文件 HTTP %s" % status)
        if len(body) > 64 * 1024:
            raise UpdateError("版本文件大小异常")
        info = json.loads(body.decode("utf-8"))
        if not isinstance(info, dict):
            raise UpdateError("版本文件格式异常")
        remote = info.get("version")
        zip_sha = info.get("zip_sha256")
        zip_size = info.get("zip_size")
        if not (isinstance(remote, str) and 0 < len(remote) <= 64
                and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.\-_]*", remote)):
            raise UpdateError("版本号异常")
        if not (isinstance(zip_sha, str)
                and re.fullmatch(r"[0-9a-f]{64}", zip_sha)):
            raise UpdateError("版本文件校验信息异常")
        if not (isinstance(zip_size, int) and 1024 <= zip_size <= MAX_ZIP_BYTES):
            raise UpdateError("版本文件大小信息异常")
    except Exception as exc:
        shown = local or "未知"
        return "offline", prefix + "版本 %s，检查更新失败（%s），使用现有版本" % (shown, exc)

    if local == remote:
        # Integrity self-check: equal version but missing package files
        # (mixed/interrupted install) must repair, not stay broken.
        manifest = sorted(set(REQUIRED).union(state.get("files") or []))
        missing = [f for f in manifest if f != VERSION_NAME and not (root / f).is_file()]
        if not missing:
            return "current", prefix + "版本 %s，已是最新" % remote
        prefix += "检测到包文件缺失（%s），自动修复；" % "、".join(missing[:3])

    try:
        deadline = time.monotonic() + download_timeout
        status, _headers, body, final_url = fetch(
            "GET", origin.rstrip("/") + ZIP_PATH, {}, remaining())
        _check_final_url(final_url, origin)
        if status != 200:
            raise UpdateError("更新包 HTTP %s" % status)
        if len(body) != zip_size or _sha256(body) != zip_sha:
            raise UpdateError("更新包校验不一致")
    except Exception as exc:
        shown = local or "未知"
        return "offline", prefix + "版本 %s，更新到 %s 失败（%s），使用现有版本" % (
            shown, remote, exc)

    stage = None
    try:
        stage = Path(tempfile.mkdtemp(prefix=".update-stage-", dir=str(root)))
        new_files = _validate_and_extract(body, stage)
        staged_version = _read_json(stage / VERSION_NAME).get("version")
        if staged_version != remote:
            raise UpdateError("更新包版本号与版本文件不一致")
        old_files = state.get("files") or list(BASELINE_FILES)
        applied = _apply(root, stage, new_files, old_files)
    except Exception as exc:
        shown = local or "未知"
        if (root / JOURNAL_NAME).exists():
            return "blocked", prefix + "%s，请关闭程序后重试，保留备份和更新日志" % exc
        return "offline", prefix + "版本 %s，更新失败（%s）" % (shown, exc)
    finally:
        if stage is not None:
            shutil.rmtree(stage, ignore_errors=True)
    new_state = {"version": remote, "origin": origin, "sha256": zip_sha,
                 "size": zip_size, "files": new_files,
                 "updated_at": int(time.time())}
    try:
        _write_json_atomic(root / STATE_NAME, new_state)
    except OSError:
        pass
    if applied:
        return "updated", prefix + "已自动更新到版本 %s" % remote
    return "current", prefix + "版本 %s，已是最新" % remote

def main(argv=None):
    ap = argparse.ArgumentParser(description="CANoe Like 全自动更新")
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent),
                    help="解压包根目录")
    ap.add_argument("--timeout", type=float, default=2.5)
    args = ap.parse_args(argv)
    if os.environ.get("CANOE_NO_UPDATE") == "1" or os.environ.get("CANOE_SKIP_UPDATE_ONCE") == "1":
        print("  自动更新: 已跳过（--no-update）")
        return 0
    try:
        status, message = update_package(args.root, timeout=args.timeout)
    except Exception as exc:
        print("  自动更新: 异常（%s），请检查后重试" % exc)
        return 11
    print("  自动更新: %s" % message)
    if status in ("busy", "blocked"):
        return 11
    return 10 if status == "updated" else 0


if __name__ == "__main__":
    sys.exit(main())

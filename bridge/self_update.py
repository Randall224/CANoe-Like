#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动时把整个工具包（含 bridge 本身）自动同步到官方最新版。

启动重算本机包指纹，并向官方站点请求 version.json 比对版本号：一致且校验通过时
直接启动；不一致或缺关键文件时下载 bridge.zip，校验哈希/条目白名单/关键文件后同步增删改。
只管理包内已知路径，用户自己的文件（DBC、日志、配置等）保留不动；
只删除上一版包清单里有、新版没有的文件。替换前备份并写日志，
替换失败尝试回退。离线或更新中断时，只启动通过内容指纹校验的本机包。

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
import threading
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
# 无清单历史包的固定顺序。新版本从包内读取，勿随打包器改动此表。
LEGACY_FILES = (
    "app/index.html", "app/app.js", "app/live.js", "app/style.css",
    "app/graphics.js", "app/parsers.js", "app/clp.js", "app/CANoe-Like.ico",
    "docs/SESSION_ASC.md", "bridge/record_console.py", "bridge/asc_record.py",
    "bridge/win_record_store.py", "bridge/bitrate.py", "bridge/PCANBasic.dll",
    "bridge/can_bridge.py", "bridge/driver_errors.py", "bridge/launcher_check.py",
    "bridge/launcher_shortcut.py", "bridge/manager.py", "bridge/periodic_tx.py",
    "bridge/requirements.txt", "bridge/self_update.py", "CANoe-Like.bat",
)
BASELINE_FILES = LEGACY_FILES + (VERSION_NAME, "bridge/page_sync.py", "version.json")
RESCUE = ("Keep the original folder, user data, update journal and backups. Download again from Help > Bridge package, "
          "extract fully to a new folder and run CANoe-Like.bat there. Do not overwrite the old folder.")


_ACTIVE_ROOTS = set()
_ACTIVE_LOCK = threading.Lock()


def _configure_stdio():
    """Windows 终端/重定向可能是 cp1252/GBK，中文 print 不能让启动崩掉。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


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
            raise UpdateError("Redirect to an unofficial address")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch(method, url, headers, timeout):
    """默认抓取：只允许 https 官方域名。返回 (status, headers小写, body, final_url)。"""
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != urlparse(OFFICIAL_ORIGIN).hostname:
        raise UpdateError("Update only from the official site")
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
        raise UpdateError("Source is not the official site")


def _validate_and_extract(body, stage):
    """校验 zip 并解压到 stage，返回排序后的文件清单。任一异常整批拒绝。"""
    if not 1024 <= len(body) <= MAX_ZIP_BYTES:
        raise UpdateError("Unexpected update size (%d bytes)" % len(body))
    try:
        archive = zipfile.ZipFile(io.BytesIO(body))
    except zipfile.BadZipFile:
        raise UpdateError("Invalid update ZIP")
    with archive:
        infos = [i for i in archive.infolist() if not i.is_dir()]
        if not infos or len(infos) > MAX_ENTRIES:
            raise UpdateError("Unexpected update entry count")
        names = []
        total = 0
        for info in infos:
            name = info.filename
            if (not _ENTRY_RE.match(name) or ".." in name.split("/")
                    or "\\" in name or name.startswith("/")):
                raise UpdateError("Invalid update path: %s" % name)
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise UpdateError("Symbolic link in update: %s" % name)
            if info.file_size > MAX_ENTRY_BYTES:
                raise UpdateError("Oversized update file: %s" % name)
            total += info.file_size
            if total > MAX_TOTAL_BYTES:
                raise UpdateError("Unexpected total extracted size")
            names.append(name)
        if len(set(names)) != len(names):
            raise UpdateError("Duplicate update entry")
        for required in REQUIRED:
            if required not in names:
                raise UpdateError("Required update file missing: %s" % required)
        faulty = archive.testzip()
        if faulty:
            raise UpdateError("Corrupt update: %s" % faulty)
        for info in infos:
            target = stage / info.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(info.filename))
    # 关键内容再验一遍，避免把错误页面/残缺代码同步进来
    bat = (stage / "CANoe-Like.bat").read_bytes()
    if bat.startswith(b"\xef\xbb\xbf") or not bat.lstrip().lower().startswith(b"@echo off"):
        raise UpdateError("Invalid launcher in update")
    index = (stage / "app/index.html").read_bytes().decode("utf-8", "replace").lower()
    if "canoe" not in index or "app.js" not in index:
        raise UpdateError("Invalid page in update")
    for py in sorted((stage / "bridge").glob("*.py")):
        try:
            compile(py.read_bytes(), py.name, "exec")
        except SyntaxError as exc:
            raise UpdateError("Update syntax error: %s (%s)" % (py.name, exc))
    return sorted(names)


def _build_files(info):
    if "files" not in info:
        return LEGACY_FILES
    names = info["files"]
    if (not isinstance(names, list) or len(names) >= MAX_ENTRIES
            or any(not isinstance(n, str) or not _ENTRY_RE.fullmatch(n)
                   or any(part in (".", "..") for part in n.split("/")) for n in names)
            or len({n.lower() for n in names + [VERSION_NAME]}) != len(names) + 1
            or not set(REQUIRED).issubset(names + [VERSION_NAME])):
        raise UpdateError("Invalid package file manifest")
    return names


def _verified_build(root, backup=None, restore=(), removed=(), zip_entries=None):
    """检查实际安装或拟回退的文件集。构建指纹用于识别混装，不是签名。"""
    def path(name):
        return (backup if name in restore else root) / name

    digest = hashlib.sha256()
    try:
        meta = path(VERSION_NAME)
        if VERSION_NAME in removed or not meta.exists():
            if "version.json" in removed:
                return None
            meta = path("version.json")  # 中间版
        if meta.stat().st_size > MAX_ENTRY_BYTES:
            return None
        info = _read_json(meta)
        version = info.get("version")
        names = _build_files(info)
        if zip_entries is not None and set(zip_entries) != set(names) | {VERSION_NAME}:
            return None
        if set(removed).intersection(names) or set(restore).difference(names, BASELINE_FILES):
            return None
        total = meta.stat().st_size
        for name in names:
            file = path(name)
            size = file.stat().st_size
            total += size
            if not file.is_file() or size > MAX_ENTRY_BYTES or total > MAX_TOTAL_BYTES:
                return None
            digest.update(name.encode() + b"\0")
            digest.update(file.read_bytes())
            digest.update(b"\0")
    except (OSError, UpdateError):
        return None
    return version if version == "build-" + digest.hexdigest()[:12] else None


def _rollback(root, journal, *, recovering=False):
    """按日志回退：删掉新增文件，把备份的旧文件放回去。"""
    root = Path(root)
    if (not isinstance(journal.get("backup"), str)
            or any(not isinstance(journal.get(key), list) or not all(isinstance(n, str) for n in journal[key])
                   for key in ("added", "replaced", "deleted"))):
        raise UpdateError("Corrupt update journal")
    backup = root / journal["backup"]
    restore = journal["replaced"] + journal["deleted"]
    if (not re.fullmatch(r"\.update-backup-[a-zA-Z0-9_-]+", journal["backup"])
            or any((".." in n.split("/") or not _ENTRY_RE.fullmatch(n)) and n != "version.json"
                   for n in restore + journal["added"])):
        raise UpdateError("Invalid journal path")
    if not backup.is_dir() or not all((backup / name).is_file() for name in restore):
        raise UpdateError("Incomplete backup")
    if recovering:
        # 先核对拟恢复的完整旧包，再触碰当前文件。残缺备份不能用于覆盖。
        entries = restore + journal["added"]
        if (len(set(entries)) != len(entries)
                or not _verified_build(root, backup, set(restore), journal["added"])):
            raise UpdateError("Journal or backup cannot restore a complete build")
    # 只撤销本次确实新增且未被用户修改的文件。旧日志仅沿用原白名单。
    hashes = journal.get("added_sha256")
    for name in journal["added"]:
        added = root / name
        if hashes is None and name in BASELINE_FILES and name not in LEGACY_FILES:
            continue
        if added.exists() and (not isinstance(hashes, dict) or added.stat().st_size > MAX_ENTRY_BYTES
                               or hashes.get(name) != _sha256(added.read_bytes())):
            raise UpdateError("New file cannot be verified. Evidence retained.")
    for name in journal["added"]:
        (root / name).unlink(missing_ok=True)
    for name in restore:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".rollback-tmp")
        shutil.copyfile(backup / name, tmp)
        os.replace(tmp, target)
    if recovering and not _verified_build(root):
        raise UpdateError("Build verification failed after rollback")
    (root / JOURNAL_NAME).unlink()
    shutil.rmtree(backup, ignore_errors=True)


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
        return False, None
    backup = Path(tempfile.mkdtemp(prefix=".update-backup-", dir=str(root)))
    journal = {"backup": backup.name, "added": additions,
               "replaced": changed, "deleted": deletions}
    try:
        journal["added_sha256"] = {n: _sha256((stage / n).read_bytes()) for n in additions}
        for name in changed + deletions:
            saved = backup / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, saved)
            if saved.read_bytes() != (root / name).read_bytes():
                raise UpdateError("Backup verification failed: %s" % name)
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
                raise UpdateError("Content mismatch after update: %s" % name)
        if not _verified_build(root):
            raise UpdateError("Build verification failed after update")
    except Exception as exc:
        try:
            _rollback(root, journal)
        except Exception as rollback:
            raise UpdateError("Replacement failed (%s), rollback failed (%s)" % (exc, rollback)) from rollback
        raise UpdateError("Replacement failed (%s), rolled back to the existing version" % exc) from exc
    # 完整新包已经逐文件核对。清理失败不应触发逆向覆盖。
    try:
        (root / JOURNAL_NAME).unlink()
    except OSError:
        return True, journal  # 仅重试清理本次写出的原日志
    shutil.rmtree(backup, ignore_errors=True)
    return True, None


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


def update_package(root, timeout=2.5, download_timeout=10.0, fetcher=None, origin=OFFICIAL_ORIGIN,
                   local_only=False):
    # Windows 字节锁对同一进程的第二次打开不冲突，半更新中重入会闯进
    # 现场回滚。进程内先按目录守卫，跨进程仍靠下面的 OS 文件锁。
    key = os.path.normcase(str(Path(root).resolve()))
    with _ACTIVE_LOCK:
        if key in _ACTIVE_ROOTS:
            return "busy", "Update in progress. Retry later."
        _ACTIVE_ROOTS.add(key)
    try:
        return _update_package_once(root, timeout, download_timeout, fetcher, origin, local_only)
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE_ROOTS.discard(key)


def _update_package_once(root, timeout=2.5, download_timeout=10.0, fetcher=None, origin=OFFICIAL_ORIGIN,
                         local_only=False):
    """按版本号检查并同步整个工具包。返回 (status, message)。

    启动只拉小版本文件比对：版本一致且关键文件齐全时不下载；
    否则下载 zip，校验 sha256/大小后同步。status: "updated" /
    "current" / "offline" 失败用校验通过的现有版 / "skipped" 不联网 / "busy" 或 "blocked" 暂停启动。
    fetcher 可注入：fetcher(method, url, headers, timeout) ->
    (status, headers小写, body, final_url)。
    """
    root = Path(root)
    source = (root / "index.html").is_file() and (root / "tools/package_bridge.py").is_file()
    if source and not (root / "app").exists():
        return "skipped", "Source checkout. Skipping automatic updates."
    if (root / ".git").exists():
        local_only = True  # 不向仓库内的解压包写入更新
    # Keep the inode stable. OS locks are released on process exit, even
    # after a crash, and cannot be stolen by a timeout during a slow copy.
    try:
        lock = (root / LOCK_NAME).open("a+b")
    except OSError as exc:
        return "blocked", "Cannot acquire update lock (%s). Check directory permissions." % exc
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
                return "busy", "Legacy update lock busy. Retry later."
        except OSError as exc:
            return "busy", "Update lock unavailable (%s). Retry later." % exc
        status, message = _update_package_locked(root, timeout, download_timeout, fetcher, origin, local_only)
        if status not in ("blocked", "busy") and not _verified_build(root):
            return "blocked", "Local package incomplete or fingerprint mismatch. Startup blocked. " + RESCUE
        return status, message


def _update_package_locked(root, timeout, download_timeout, fetcher, origin, local_only):
    path = root / JOURNAL_NAME
    state = _read_json(root / STATE_NAME)
    verified = _verified_build(root)
    prefix = ""
    if path.exists():
        if verified:
            # 仅重试清理本更新器确认为已完成的那一份日志。其他现场只读保留。
            try:
                if (state.get("version") == verified and state.get("pending_cleanup")
                        and _sha256(path.read_bytes()) == state["pending_cleanup"]):
                    if local_only:
                        return "current", "Local %s content verified. Journal cleanup pending next normal startup" % verified
                    path.unlink()  # 延迟清理仅移除已确认日志，保留旧备份
                else:
                    return "current", "Local %s content verified. Abnormal journal and backups retained. Updates paused. To resume, %s" % (verified, RESCUE)
            except OSError:
                return "current", "Local %s content verified. Cleanup blocked. Close the program holding files and retry." % verified
        elif local_only:
            return "blocked", "Local package not verified. Cannot skip unfinished update. " + RESCUE
        else:
            try:
                _rollback(root, _read_json(path), recovering=True)
            except OSError as exc:
                if _verified_build(root):
                    return "offline", "Old content verified. Rollback cleanup blocked (%s). Journal and backups retained. Updates paused. " % exc
                return "blocked", "Previous rollback failed (%s). Close the program holding files and retry. If still blocked, %s" % (exc, RESCUE)
            except UpdateError as exc:
                return "blocked", "Update journal or backup unavailable (%s). %s" % (exc, RESCUE)
            prefix = "Interrupted update rolled back. "
            verified = _verified_build(root)
    if local_only:
        if not verified:
            return "blocked", "Local package not verified. --no-update skips network access only. " + RESCUE
        return "skipped", "Local %s content verified. Network update skipped." % verified
    if not _is_package_layout(root):
        return "blocked", "Cannot confirm installation directory. " + RESCUE
    fetch = fetcher or _fetch
    local = _local_version(root, state)
    # 版本检查短超时：已是最新/离线时快速放行不卡启动；
    # 真有新版下载 zip 时才给较长时限。
    deadline = time.monotonic() + timeout

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise UpdateError("Update timed out")
        return left

    try:
        status, _headers, body, final_url = fetch(
            "GET", origin.rstrip("/") + VERSION_PATH, {}, remaining())
        _check_final_url(final_url, origin)
        if status != 200:
            raise UpdateError("Version file HTTP %s" % status)
        if len(body) > 64 * 1024:
            raise UpdateError("Unexpected version file size")
        info = json.loads(body.decode("utf-8"))
        if not isinstance(info, dict):
            raise UpdateError("Invalid version file")
        remote = info.get("version")
        zip_sha = info.get("zip_sha256")
        zip_size = info.get("zip_size")
        if not (isinstance(remote, str) and 0 < len(remote) <= 64
                and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.\-_]*", remote)):
            raise UpdateError("Invalid version identifier")
        if not (isinstance(zip_sha, str)
                and re.fullmatch(r"[0-9a-f]{64}", zip_sha)):
            raise UpdateError("Invalid version checksum field")
        if not (isinstance(zip_size, int) and 1024 <= zip_size <= MAX_ZIP_BYTES):
            raise UpdateError("Invalid version size field")
    except Exception as exc:
        shown = local or "unknown"
        return "offline", prefix + "Version %s, update check failed (%s), using existing version" % (shown, exc)

    if local == remote:
        # 同版本时允许补齐缺失项，但不覆盖混装内容。
        manifest = sorted(set(REQUIRED).union(state.get("files") or []))
        missing = [f for f in manifest if f != VERSION_NAME and not (root / f).is_file()]
        if not missing and verified:
            return "current", prefix + "Version %s is current" % remote
        if missing:
            prefix += "Package files missing (%s). Repairing. " % "、".join(missing[:3])

    try:
        deadline = time.monotonic() + download_timeout
        status, _headers, body, final_url = fetch(
            "GET", origin.rstrip("/") + ZIP_PATH, {}, remaining())
        _check_final_url(final_url, origin)
        if status != 200:
            raise UpdateError("Package HTTP %s" % status)
        if len(body) != zip_size or _sha256(body) != zip_sha:
            raise UpdateError("Update checksum mismatch")
    except Exception as exc:
        shown = local or "unknown"
        return "offline", prefix + "Version %s, update to %s failed (%s), using existing version" % (
            shown, remote, exc)

    stage = None
    try:
        stage = Path(tempfile.mkdtemp(prefix=".update-stage-", dir=str(root)))
        new_files = _validate_and_extract(body, stage)
        staged_version = _read_json(stage / VERSION_NAME).get("version")
        if staged_version != remote or not _verified_build(stage, zip_entries=new_files):
            raise UpdateError("Package version differs from version manifest")
        if not verified:
            # 未知混装不能覆盖。仅允许从同版已校验包补齐缺失项。
            if local != remote or any(
                    (root / n).exists() and (root / n).read_bytes() != (stage / n).read_bytes()
                    for n in new_files):
                return "blocked", "Local package not verified. " + RESCUE
        old_files = []
        if verified:
            previous = _build_files(_read_json(root / VERSION_NAME))
            managed = set(previous) | {VERSION_NAME, "version.json", "bridge/page_sync.py"}
            # 清单只用于验证，不增加可删除项；删除仍须原状态或历史白名单授权。
            old_files = managed.intersection(state.get("files") or BASELINE_FILES)
            if any((root / n).exists() for n in set(new_files) - managed):
                raise UpdateError("New package file conflicts with an existing local file. Original retained.")
        applied, pending = _apply(root, stage, new_files, old_files)
    except Exception as exc:
        shown = local or "unknown"
        if path.exists():
            if _verified_build(root):
                return "offline", prefix + "%s. Local content verified. Journal and backups retained. Updates paused." % exc
            return "blocked", prefix + "%s. Close the program holding files and retry. If still blocked, %s" % (exc, RESCUE)
        return "offline", prefix + "Version %s, update failed (%s)" % (shown, exc)
    finally:
        if stage is not None:
            shutil.rmtree(stage, ignore_errors=True)
    new_state = {"version": remote, "origin": origin, "sha256": zip_sha,
                 "size": zip_size, "files": new_files,
                 "updated_at": int(time.time())}
    try:
        if pending:
            prefix += "New local package verified. Cleanup blocked. Backups retained. "
            new_state["pending_cleanup"] = _sha256(json.dumps(pending, ensure_ascii=False).encode())
        _write_json_atomic(root / STATE_NAME, new_state)
    except OSError:
        pass
    if applied:
        return "updated", prefix + "Updated to version %s" % remote
    return "current", prefix + "Version %s is current" % remote

def main(argv=None):
    _configure_stdio()
    ap = argparse.ArgumentParser(description="CANoe Like automatic updater")
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent),
                    help="Root of extracted package")
    ap.add_argument("--timeout", type=float, default=2.5)
    args = ap.parse_args(argv)
    local_only = os.environ.get("CANOE_NO_UPDATE") == "1" or os.environ.get("CANOE_SKIP_UPDATE_ONCE") == "1"
    try:
        status, message = update_package(args.root, timeout=args.timeout, local_only=local_only)
    except Exception as exc:
        print("  Automatic update: error (%s). %s" % (exc, RESCUE))
        return 11
    print("  Automatic update: %s" % message)
    if status in ("busy", "blocked"):
        return 11
    return 10 if status == "updated" else 0


if __name__ == "__main__":
    sys.exit(main())

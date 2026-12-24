#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动时把整个工具包（含 bridge 本身）自动同步到官方最新版。

只从官方站点下载 bridge.zip：先用 ETag/Last-Modified 条件请求判断变化，
没变不下载；变了才下载，校验条目白名单与关键文件后才同步增删改。
只管理包内已知路径，用户自己的文件（DBC、日志、配置等）保留不动；
只删除上一版包清单里有、新版没有的文件。替换前备份并写日志，
任一步失败自动回退旧版；离线或校验不过直接用现有版本，不影响启动。

由 CANoe-Like.bat 在 bridge 正式启动前调用（更新器与 bat 都从临时副本
运行，替换自身文件不会被 Windows 文件锁挡住）。退出码 10 表示已更新，
bat 随即用新版脚本重新启动；其余情况退出码 0，继续用现有版本启动。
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
STATE_NAME = ".update-state.json"
JOURNAL_NAME = ".update-journal.json"
MAX_ZIP_BYTES = 8 * 1024 * 1024
MAX_ENTRIES = 200
MAX_ENTRY_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024
REQUIRED = ("CANoe-Like.bat", "app/index.html", "bridge/manager.py",
            "bridge/can_bridge.py", "bridge/self_update.py")
_ENTRY_RE = re.compile(r"^(CANoe-Like\.bat|(app|bridge|docs)/[A-Za-z0-9_.\-]+"
                       r"(/[A-Za-z0-9_.\-]+)*)$")
# 首次更新时上一版包的清单（之后以 .update-state.json 记录的清单为准），
# 删除只发生在这个清单与新包的差集里，用户文件永远不在删除范围。
BASELINE_FILES = (
    "CANoe-Like.bat",
    "app/app.js", "app/clp.js", "app/graphics.js", "app/index.html",
    "app/live.js", "app/parsers.js", "app/style.css",
    "bridge/PCANBasic.dll", "bridge/asc_record.py", "bridge/bitrate.py",
    "bridge/can_bridge.py", "bridge/driver_errors.py",
    "bridge/launcher_check.py", "bridge/manager.py", "bridge/page_sync.py",
    "bridge/periodic_tx.py", "bridge/record_console.py",
    "bridge/requirements.txt", "bridge/self_update.py",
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
    backup = root / journal.get("backup", "")
    for name in journal.get("added", []):
        try:
            (root / name).unlink()
        except OSError:
            pass
    if backup.is_dir():
        for path in sorted(backup.rglob("*")):
            if path.is_file():
                rel = path.relative_to(backup)
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                tmp = target.with_name(target.name + ".rollback-tmp")
                shutil.copyfile(path, tmp)
                os.replace(tmp, target)
        shutil.rmtree(backup, ignore_errors=True)
    try:
        (root / JOURNAL_NAME).unlink()
    except OSError:
        pass


def _recover(root):
    """上次更新中途被打断时，先回退到更新前状态。返回是否回退过。"""
    journal_path = Path(root) / JOURNAL_NAME
    if not journal_path.is_file():
        return False
    journal = _read_json(journal_path)
    if journal.get("backup"):
        _rollback(root, journal)
        return True
    try:
        journal_path.unlink()
    except OSError:
        pass
    return False


def _apply(root, stage, new_files, old_files):
    """把 stage 同步到 root：增、改、删（仅旧清单差集），失败自动回退。"""
    root = Path(root)
    new_set, old_set = set(new_files), set(old_files)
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
        _write_json_atomic(root / JOURNAL_NAME, journal)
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
    except Exception:
        _rollback(root, journal)
        raise
    shutil.rmtree(backup, ignore_errors=True)
    try:
        (root / JOURNAL_NAME).unlink()
    except OSError:
        pass
    return True


def _is_package_layout(root):
    root = Path(root)
    return ((root / "app/index.html").is_file()
            and (root / "bridge/manager.py").is_file()
            and (root / "CANoe-Like.bat").is_file()
            and not (root / ".git").exists())


def update_package(root, timeout=10.0, fetcher=None, origin=OFFICIAL_ORIGIN):
    """检查并同步整个工具包。返回 (status, message)。

    status: "updated" 已更新 / "current" 已是最新 / "offline" 失败用现有版 /
    "skipped" 非解压包布局跳过。fetcher 可注入以便测试：
    fetcher(method, url, headers, timeout) -> (status, headers小写, body, final_url)。
    """
    root = Path(root)
    recovered = _recover(root)
    prefix = "上次更新中断已回退；" if recovered else ""
    if not _is_package_layout(root):
        return "skipped", prefix + "非解压包目录，跳过自动更新"
    fetch = fetcher or _fetch
    url = origin.rstrip("/") + ZIP_PATH
    state = _read_json(root / STATE_NAME)
    deadline = time.monotonic() + timeout

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise UpdateError("更新超时")
        return left

    validators = {}
    if state.get("etag"):
        validators["If-None-Match"] = state["etag"]
    if state.get("last_modified"):
        validators["If-Modified-Since"] = state["last_modified"]
    try:
        status, headers, _body, final_url = fetch("HEAD", url, validators, remaining())
        _check_final_url(final_url, origin)
        if status == 304:
            return "current", prefix + "已是最新版"
        if status != 200:
            raise UpdateError("HTTP %s" % status)
        if state and headers.get("etag") and headers["etag"] == state.get("etag"):
            return "current", prefix + "已是最新版"
        if (state and headers.get("last-modified")
                and headers["last-modified"] == state.get("last_modified")
                and headers.get("content-length")
                and str(headers["content-length"]) == str(state.get("size"))):
            return "current", prefix + "已是最新版"
        status, headers, body, final_url = fetch("GET", url, validators, remaining())
        _check_final_url(final_url, origin)
        if status == 304:
            return "current", prefix + "已是最新版"
        if status != 200:
            raise UpdateError("HTTP %s" % status)
    except Exception as exc:
        return "offline", prefix + "自动更新失败（%s），使用现有版本" % exc

    digest = _sha256(body)
    stage = None
    try:
        stage = Path(tempfile.mkdtemp(prefix=".update-stage-", dir=str(root)))
        new_files = _validate_and_extract(body, stage)
        old_files = state.get("files") or list(BASELINE_FILES)
        applied = _apply(root, stage, new_files, old_files)
    except Exception as exc:
        return "offline", prefix + "自动更新失败（%s），已回退现有版本" % exc
    finally:
        if stage is not None:
            shutil.rmtree(stage, ignore_errors=True)
    new_state = {"version": 1, "origin": origin, "sha256": digest,
                 "size": len(body), "files": new_files,
                 "updated_at": int(time.time())}
    if headers.get("etag"):
        new_state["etag"] = headers["etag"]
    if headers.get("last-modified"):
        new_state["last_modified"] = headers["last_modified"]
    try:
        _write_json_atomic(root / STATE_NAME, new_state)
    except OSError:
        pass
    if applied:
        return "updated", prefix + "已自动更新到最新版"
    return "current", prefix + "已是最新版"


def main(argv=None):
    ap = argparse.ArgumentParser(description="CANoe Like 全自动更新")
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent),
                    help="解压包根目录")
    ap.add_argument("--timeout", type=float, default=10.0)
    args = ap.parse_args(argv)
    if os.environ.get("CANOE_NO_UPDATE") == "1" or os.environ.get("CANOE_SKIP_UPDATE_ONCE") == "1":
        print("  自动更新: 已跳过（--no-update）")
        return 0
    try:
        status, message = update_package(args.root, timeout=args.timeout)
    except Exception as exc:  # 更新器自身异常绝不挡启动
        print("  自动更新: 失败（%s），使用现有版本" % exc)
        return 0
    print("  自动更新: %s" % message)
    return 10 if status == "updated" else 0


if __name__ == "__main__":
    sys.exit(main())

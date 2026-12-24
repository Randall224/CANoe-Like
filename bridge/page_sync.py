#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动时把官方站点的最新页面同步到本机缓存，供本机页面（含录制）使用。

只同步静态页面文件，绝不下载或执行程序代码；bridge 本身不自动更新。
任一文件失败、超时或内容异常时整批放弃，保留本地旧版（缓存或打包自带）。
全部文件先下载校验，再原子替换缓存目录，不会出现半新半旧。
"""

import hashlib
import json
import os
import shutil
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse

OFFICIAL_ORIGIN = "https://canoe-like.pages.dev"
PAGE_FILES = ("index.html", "app.js", "live.js", "style.css",
              "graphics.js", "parsers.js", "clp.js")
CACHE_DIR_NAME = ".page-cache"
META_NAME = ".sync-meta.json"
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_TOTAL_BYTES = 6 * 1024 * 1024
MIN_FILE_BYTES = 64
_CONTENT_TYPES = {
    "index.html": ("text/html",),
    "style.css": ("text/css",),
}
_JS_TYPES = ("application/javascript", "text/javascript", "application/x-javascript")


class PageSyncError(Exception):
    pass


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def complete_dir(path):
    return all((Path(path) / name).is_file() for name in PAGE_FILES)


def bundled_dir(root):
    root = Path(root)
    if (root / "app" / "index.html").is_file():
        return root / "app"
    return root


def cache_dir(root):
    return Path(root) / CACHE_DIR_NAME


def static_dir(root, use_cache=True):
    """管理器托管目录：完整缓存优先，其次打包自带 app/，最后仓库根。

    全量自动更新刚换过 app/ 时，旧页面缓存可能比新 app/ 还旧：
    更新状态文件比缓存同步记录新，就先托管 app/，等页面同步刷新缓存。
    """
    root = Path(root)
    if use_cache and complete_dir(cache_dir(root)):
        state = root / ".update-state.json"
        meta = cache_dir(root) / META_NAME
        try:
            if state.is_file() and state.stat().st_mtime > meta.stat().st_mtime:
                return bundled_dir(root)
        except OSError:
            pass
        return cache_dir(root)
    return bundled_dir(root)


def _read_meta(cache):
    try:
        meta = json.loads((cache / META_NAME).read_text(encoding="utf-8"))
        if isinstance(meta, dict) and isinstance(meta.get("files"), dict):
            return meta
    except (OSError, ValueError):
        pass
    return {}


def _validate(name, data, content_type):
    if not MIN_FILE_BYTES <= len(data) <= MAX_FILE_BYTES:
        raise PageSyncError("%s 大小异常（%d 字节）" % (name, len(data)))
    ctype = (content_type or "").split(";")[0].strip().lower()
    allowed = _CONTENT_TYPES.get(name, _JS_TYPES)
    if ctype and ctype not in allowed:
        raise PageSyncError("%s 类型异常（%s）" % (name, ctype))
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise PageSyncError("%s 不是 UTF-8 文本" % name)
    stripped = text.lstrip("\ufeff \t\r\n").lower()
    if name == "index.html":
        if "<html" not in stripped[:512] or "canoe" not in stripped:
            raise PageSyncError("index.html 内容异常")
        for ref in ("app.js", "style.css"):
            if ref not in text:
                raise PageSyncError("index.html 缺少 %s 引用" % ref)
    elif stripped.startswith(("<!doctype", "<html")):
        raise PageSyncError("%s 疑似错误页面" % name)


class _SameHostRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urlparse(req.full_url), urlparse(newurl)
        if new.scheme != "https" or new.hostname != old.hostname:
            raise PageSyncError("重定向到非官方地址")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch(url, headers, timeout):
    """默认抓取：只允许 https 官方域名，返回 (status, headers, body, final_url)。"""
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != urlparse(OFFICIAL_ORIGIN).hostname:
        raise PageSyncError("只允许从官方站点同步")
    req = urllib.request.Request(url, headers=dict(headers, **{
        "User-Agent": "CANoeLike-PageSync/1",
        "Accept-Encoding": "identity",
    }))
    opener = urllib.request.build_opener(_SameHostRedirect())
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read(MAX_FILE_BYTES + 1)
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, body, resp.geturl()
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            return 304, {k.lower(): v for k, v in exc.headers.items()}, b"", url
        raise PageSyncError("HTTP %d" % exc.code)


def sync_page(root, timeout=4.0, fetcher=None, origin=OFFICIAL_ORIGIN):
    """同步最新页面到 root/.page-cache。返回 (status, message)。

    status: "updated" 已更新 / "current" 已是最新 / "offline" 失败用本地版。
    fetcher 可注入以便测试：fetcher(url, headers, timeout) ->
    (status, headers小写dict, body, final_url)。
    """
    root = Path(root)
    cache = cache_dir(root)
    base = static_dir(root)
    fetch = fetcher or _fetch
    deadline = time.monotonic() + timeout

    base_bytes = {}
    for name in PAGE_FILES:
        try:
            base_bytes[name] = (base / name).read_bytes()
        except OSError:
            base_bytes[name] = None

    meta = _read_meta(cache) if complete_dir(cache) else {}
    meta_files = meta.get("files") or {}
    # 校验器只在与缓存内容哈希一致时才可信，避免拿旧 ETag 认新文件
    validators = {}
    if complete_dir(cache):
        for name in PAGE_FILES:
            entry = meta_files.get(name) or {}
            if entry.get("sha256") == _sha256(base_bytes[name] or b""):
                validators[name] = entry

    def one(name):
        headers = {}
        entry = validators.get(name) or {}
        if entry.get("etag"):
            headers["If-None-Match"] = entry["etag"]
        if entry.get("last_modified"):
            headers["If-Modified-Since"] = entry["last_modified"]
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise PageSyncError("同步超时")
        status, resp_headers, body, final_url = fetch(
            origin.rstrip("/") + "/" + name, headers, remaining)
        final = urlparse(final_url)
        if final.scheme != "https" or final.hostname != urlparse(origin).hostname:
            raise PageSyncError("来源不是官方站点")
        if status == 304:
            if base_bytes[name] is None:
                raise PageSyncError("%s 本地缺失却收到 304" % name)
            return name, base_bytes[name], entry
        if status != 200:
            raise PageSyncError("%s HTTP %s" % (name, status))
        _validate(name, body, resp_headers.get("content-type"))
        new_entry = {"sha256": _sha256(body)}
        if resp_headers.get("etag"):
            new_entry["etag"] = resp_headers["etag"]
        if resp_headers.get("last-modified"):
            new_entry["last_modified"] = resp_headers["last-modified"]
        return name, body, new_entry

    try:
        with ThreadPoolExecutor(max_workers=len(PAGE_FILES)) as pool:
            results = list(pool.map(one, PAGE_FILES))
    except Exception as exc:
        return "offline", "页面同步失败（%s），使用本地版" % exc

    total = sum(len(body) for _, body, _ in results)
    if total > MAX_TOTAL_BYTES:
        return "offline", "页面同步失败（总大小异常），使用本地版"

    # 与托管基准和现有缓存都比：全量更新后 app/ 已新、缓存还旧时，
    # 即使站点页面与 app/ 相同，也要把缓存换成新版，不能只刷新 meta。
    cache_bytes = {}
    if complete_dir(cache):
        for name in PAGE_FILES:
            try:
                cache_bytes[name] = (cache / name).read_bytes()
            except OSError:
                cache_bytes[name] = None
    changed = any(base_bytes[name] != body or cache_bytes.get(name) != body
                  for name, body, _ in results)
    if not changed and complete_dir(cache):
        # 内容没变；仅在校验器更新时刷新 meta，避免下次重复下载
        new_meta = {"version": 1, "origin": origin,
                    "files": {name: entry for name, _, entry in results}}
        if new_meta != meta:
            try:
                tmp = cache / (META_NAME + ".tmp")
                tmp.write_text(json.dumps(new_meta), encoding="utf-8")
                os.replace(tmp, cache / META_NAME)
            except OSError:
                pass
        return "current", "页面已是最新"

    # 全部下载校验成功后才落盘：临时目录写齐，再整目录原子替换
    stage = backup = None
    try:
        stage = Path(tempfile.mkdtemp(prefix=".page-cache-new-", dir=str(root)))
        for name, body, _ in results:
            (stage / name).write_bytes(body)
        new_meta = {"version": 1, "origin": origin,
                    "files": {name: entry for name, _, entry in results}}
        (stage / META_NAME).write_text(json.dumps(new_meta), encoding="utf-8")
        if cache.exists():
            backup = Path(tempfile.mkdtemp(prefix=".page-cache-old-", dir=str(root)))
            backup.rmdir()
            os.replace(cache, backup)
        try:
            os.replace(stage, cache)
            stage = None
        except OSError:
            if backup is not None and backup.exists() and not cache.exists():
                os.replace(backup, cache)
                backup = None
            raise
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)
    except OSError as exc:
        return "offline", "页面同步写入失败（%s），使用本地版" % exc
    finally:
        if stage is not None:
            shutil.rmtree(stage, ignore_errors=True)
    if changed:
        return "updated", "页面已更新到最新版"
    return "current", "页面已是最新"

import importlib.util
import json
from pathlib import Path
import os
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("page_sync", ROOT / "bridge/page_sync.py")
page_sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page_sync)

TYPES = {"index.html": "text/html", "style.css": "text/css"}


def body_for(name, tag):
    if name == "index.html":
        return ("<html><title>CANoe Like %s</title>"
                "<link href=style.css><script src=app.js></script></html>" % tag).encode() * 2
    return ("/* %s %s */ " % (name, tag)).encode() * 8


class FakeSite:
    def __init__(self, tag="v2", fail=None, etag=True):
        self.tag, self.fail, self.etag = tag, fail, etag
        self.requests = []

    def __call__(self, url, headers, timeout):
        name = url.rsplit("/", 1)[-1]
        self.requests.append((name, dict(headers)))
        if name == self.fail:
            raise OSError("network down")
        etag = '"%s-%s"' % (name, self.tag)
        if self.etag and headers.get("If-None-Match") == etag:
            return 304, {"etag": etag}, b"", url
        return 200, {"content-type": TYPES.get(name, "application/javascript"),
                     "etag": etag}, body_for(name, self.tag), url


class PageSyncTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        app = self.root / "app"
        app.mkdir()
        for name in page_sync.PAGE_FILES:
            (app / name).write_bytes(body_for(name, "v1"))

    def tearDown(self):
        self.temp.cleanup()

    def cached(self, name):
        return (self.root / ".page-cache" / name).read_bytes()

    def test_successful_update_replaces_cache_atomically(self):
        status, _ = page_sync.sync_page(self.root, fetcher=FakeSite("v2"))
        self.assertEqual(status, "updated")
        for name in page_sync.PAGE_FILES:
            self.assertEqual(self.cached(name), body_for(name, "v2"))
        # 打包自带 app/ 不被改动，托管优先缓存
        self.assertEqual((self.root / "app/index.html").read_bytes(),
                         body_for("index.html", "v1"))
        self.assertEqual(page_sync.static_dir(self.root), self.root / ".page-cache")
        self.assertEqual(page_sync.static_dir(self.root, use_cache=False),
                         self.root / "app")

    def test_offline_keeps_bundled_and_creates_no_cache(self):
        def down(url, headers, timeout):
            raise OSError("no network")
        status, msg = page_sync.sync_page(self.root, fetcher=down)
        self.assertEqual(status, "offline")
        self.assertIn("本地版", msg)
        self.assertFalse((self.root / ".page-cache").exists())

    def test_partial_failure_does_not_replace_existing_cache(self):
        page_sync.sync_page(self.root, fetcher=FakeSite("v2"))
        status, _ = page_sync.sync_page(
            self.root, fetcher=FakeSite("v3", fail="parsers.js"))
        self.assertEqual(status, "offline")
        for name in page_sync.PAGE_FILES:
            self.assertEqual(self.cached(name), body_for(name, "v2"))

    def test_unchanged_uses_conditional_requests(self):
        page_sync.sync_page(self.root, fetcher=FakeSite("v2"))
        site = FakeSite("v2")
        status, _ = page_sync.sync_page(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertTrue(all(h.get("If-None-Match") for _, h in site.requests))

    def test_invalid_content_rejected_wholesale(self):
        def bad(url, headers, timeout):
            name = url.rsplit("/", 1)[-1]
            return 200, {"content-type": "text/html"}, b"<html>error</html>" * 8, url
        status, _ = page_sync.sync_page(self.root, fetcher=bad)
        self.assertEqual(status, "offline")
        self.assertFalse((self.root / ".page-cache").exists())

    def test_meta_records_hashes(self):
        page_sync.sync_page(self.root, fetcher=FakeSite("v2"))
        meta = json.loads((self.root / ".page-cache/.sync-meta.json").read_text())
        self.assertEqual(set(meta["files"]), set(page_sync.PAGE_FILES))

    def test_stale_cache_after_package_update_not_served(self):
        # 全量更新后 app/ 已是 v2、缓存还是 v1：先托管 app/，
        # 页面同步后缓存也被换成 v2（站点与 app/ 相同也不能只刷 meta）
        page_sync.sync_page(self.root, fetcher=FakeSite("v1"))
        for name in page_sync.PAGE_FILES:
            (self.root / "app" / name).write_bytes(body_for(name, "v2"))
        state = self.root / ".update-state.json"
        state.write_text("{}", encoding="utf-8")
        future = time.time() + 10
        os.utime(state, (future, future))
        self.assertEqual(page_sync.static_dir(self.root), self.root / "app")
        status, _ = page_sync.sync_page(self.root, fetcher=FakeSite("v2"))
        self.assertEqual(status, "updated")
        for name in page_sync.PAGE_FILES:
            self.assertEqual(self.cached(name), body_for(name, "v2"))


if __name__ == "__main__":
    unittest.main()

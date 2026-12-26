import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "self_update", ROOT / "bridge/self_update.py")
self_update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(self_update)


def package_files(tag, extra=None, drop=()):
    files = {
        "CANoe-Like.bat": ("@echo off\r\nrem %s\r\n" % tag).encode(),
        "app/index.html": ("<html><title>CANoe Like %s</title>"
                           "<script src=app.js></script></html>" % tag).encode() * 4,
        "app/app.js": ("// app %s " % tag).encode() * 16,
        **{"app/" + f: b"/* fixture */" for f in ("parsers.js","live.js","graphics.js","clp.js","style.css")},
        "bridge/manager.py": ("# manager %s\n" % tag).encode() * 8,
        "bridge/can_bridge.py": ("# bridge %s\n" % tag).encode() * 8,
        "bridge/self_update.py": ("# updater %s\n" % tag).encode() * 8,
        "bridge/launcher_shortcut.py": ("# shortcut %s\n" % tag).encode() * 8,
        "app/CANoe-Like.ico": b"\x00\x00\x01\x00" + tag.encode() * 16,
        "bridge/old_only.py": ("# old %s\n" % tag).encode() * 8,
        "docs/SESSION_ASC.md": ("# docs %s\n" % tag).encode() * 8,
        "bridge/version.json": json.dumps({"version": tag}).encode(),
    }
    for name in drop:
        files.pop(name, None)
    if extra:
        files.update(extra)
    return files


def make_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return buf.getvalue()


class FakeSite:
    """站点替身：/version.json 小文件 + /bridge.zip。version 由 etag 去引号。"""

    def __init__(self, body, etag='"v2"', fail=False, bad_version=False):
        self.body, self.etag, self.fail = body, etag, fail
        self.bad_version = bad_version
        self.methods = []
        self.urls = []

    def __call__(self, method, url, headers, timeout):
        self.methods.append(method)
        self.urls.append(url)
        if self.fail:
            raise OSError("network down")
        if url.endswith("/version.json"):
            if self.bad_version:
                return 200, {"content-type": "application/json"}, b"not json", url
            info = {"version": self.etag.strip('"'),
                    "zip_sha256": hashlib.sha256(self.body).hexdigest(),
                    "zip_size": len(self.body)}
            return 200, {"content-type": "application/json"}, \
                json.dumps(info).encode(), url
        return 200, {"content-type": "application/zip"}, self.body, url


class SelfUpdateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.old = package_files("v1")
        for name, data in self.old.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        # 上一版清单与本地一致（含之后会被删掉的 old_only.py）
        (self.root / ".update-state.json").write_text(json.dumps({
            "version": "v1", "sha256": "old", "size": 1,
            "files": sorted(self.old)}), encoding="utf-8")
        # 用户自己的文件，任何情况下都不能动
        (self.root / "my.dbc").write_bytes(b"user dbc")
        (self.root / "bridge/my_notes.txt").write_bytes(b"user notes")
        (self.root / ".page-cache").mkdir()
        (self.root / ".page-cache/index.html").write_bytes(b"cached")

    def tearDown(self):
        self.temp.cleanup()

    def assert_user_files_kept(self):
        self.assertEqual((self.root / "my.dbc").read_bytes(), b"user dbc")
        self.assertEqual((self.root / "bridge/my_notes.txt").read_bytes(),
                         b"user notes")
        self.assertEqual((self.root / ".page-cache/index.html").read_bytes(),
                         b"cached")

    def test_update_syncs_add_change_delete_and_keeps_user_files(self):
        new = package_files("v2", drop=("bridge/old_only.py",), extra={
            "bridge/new_module.py": b"# new module\n" * 8})
        site = FakeSite(make_zip(new))
        status, _ = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "updated")
        for name, data in new.items():
            self.assertEqual((self.root / name).read_bytes(), data, name)
        self.assertFalse((self.root / "bridge/old_only.py").exists())
        self.assert_user_files_kept()
        state = json.loads((self.root / ".update-state.json").read_text())
        self.assertEqual(state["version"], "v2")
        self.assertEqual(state["files"], sorted(new))
        self.assertFalse((self.root / ".update-journal.json").exists())
        self.assertCountEqual(self.root.glob(".update-*"), [
            self.root / ".update-state.json", self.root / ".update-lock"])

    def test_same_version_only_fetches_version_file(self):
        body = make_zip(package_files("v1"))
        site = FakeSite(body, etag='"v1"')
        status, msg = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertIn("版本 v1，已是最新", msg)
        # 只拉小版本文件，不查 zip、不下载
        self.assertEqual(len(site.urls), 1)
        self.assertTrue(site.urls[0].endswith("/version.json"))

    def test_bad_version_file_falls_back(self):
        site = FakeSite(make_zip(package_files("v2")), bad_version=True)
        status, msg = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "offline")
        self.assertIn("现有版本", msg)
        self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                         self.old["bridge/manager.py"])
        self.assert_user_files_kept()

    def test_offline_keeps_existing_version(self):
        status, msg = self_update.update_package(
            self.root, fetcher=FakeSite(b"", fail=True))
        self.assertEqual(status, "offline")
        self.assertIn("现有版本", msg)
        self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                         self.old["bridge/manager.py"])
        self.assert_user_files_kept()

    def test_invalid_zip_rejected_wholesale(self):
        for body in (b"not a zip" * 200,
                     make_zip({"../evil.py": b"x" * 2048}),
                     make_zip(package_files("v2", drop=("bridge/manager.py",)))):
            status, _ = self_update.update_package(
                self.root, fetcher=FakeSite(body))
            self.assertEqual(status, "offline")
            self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                             self.old["bridge/manager.py"])
            self.assertTrue((self.root / "bridge/old_only.py").exists())
        self.assert_user_files_kept()

    def test_path_traversal_and_symlink_rejected(self):
        files = package_files("v2")
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as archive:
            for name, data in files.items():
                archive.writestr(name, data)
            info = zipfile.ZipInfo("bridge/link.py")
            info.create_system = 3
            info.external_attr = 0o120777 << 16
            archive.writestr(info, "/etc/passwd")
        status, _ = self_update.update_package(
            self.root, fetcher=FakeSite(buf.getvalue()))
        self.assertEqual(status, "offline")
        self.assertFalse((self.root / "bridge/link.py").exists())

    def test_apply_failure_rolls_back(self):
        new = package_files("v2", drop=("bridge/old_only.py",), extra={
            "bridge/new_module.py": b"# new\n" * 8})
        real_replace = self_update.os.replace
        calls = {"n": 0}

        def flaky(src, dst):
            calls["n"] += 1
            if str(dst).endswith("manager.py") and ".update-tmp" in str(src):
                raise OSError("file locked")
            return real_replace(src, dst)

        self_update.os.replace = flaky
        try:
            status, msg = self_update.update_package(
                self.root, fetcher=FakeSite(make_zip(new)))
        finally:
            self_update.os.replace = real_replace
        self.assertEqual(status, "offline")
        self.assertIn("回退", msg)
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data, name)
        self.assertFalse((self.root / "bridge/new_module.py").exists())
        self.assert_user_files_kept()

    def test_interrupted_update_recovered_on_next_start(self):
        # 模拟上次替换中途被杀：新文件已落盘、日志与备份还在
        backup = self.root / ".update-backup-test"
        (backup / "bridge").mkdir(parents=True)
        (backup / "bridge/manager.py").write_bytes(self.old["bridge/manager.py"])
        (self.root / "bridge/manager.py").write_bytes(b"# half new\n")
        (self.root / "bridge/added.py").write_bytes(b"# added\n")
        (self.root / ".update-journal.json").write_text(json.dumps({
            "backup": backup.name, "added": ["bridge/added.py"],
            "replaced": ["bridge/manager.py"], "deleted": []}), encoding="utf-8")
        status, msg = self_update.update_package(
            self.root, fetcher=FakeSite(b"", fail=True))
        self.assertEqual(status, "offline")
        self.assertIn("回退", msg)
        self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                         self.old["bridge/manager.py"])
        self.assertFalse((self.root / "bridge/added.py").exists())
        self.assertFalse((self.root / ".update-journal.json").exists())

    def test_first_run_same_version_no_download(self):
        (self.root / ".update-state.json").unlink()
        site = FakeSite(make_zip(self.old), etag='"v1"')
        status, _ = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertEqual(len(site.urls), 1)  # 本地 bridge/version.json 一致，不下载

    def test_zip_entries_within_legacy_updater_whitelist(self):
        # 旧版更新器（ETag 机制）白名单只有 bat + app/bridge/docs，
        # 根目录 version.json 曾让它拒绝整包、自动更新链路断掉。
        import re
        legacy = re.compile(r"^(CANoe-Like\.bat|(app|bridge|docs)/"
                            r"[A-Za-z0-9_.\-]+(/[A-Za-z0-9_.\-]+)*)$")
        for name in package_files("v2"):
            self.assertRegex(name, legacy, name)
        # 打包清单同样不许出现白名单外条目
        spec2 = importlib.util.spec_from_file_location(
            "package_bridge", ROOT / "tools/package_bridge.py")
        pkg = importlib.util.module_from_spec(spec2)
        spec2.loader.exec_module(pkg)
        for _src, arc in pkg.FILES:
            self.assertRegex(arc, legacy, arc)

    def test_legacy_root_version_json_local_state_compatible(self):
        # 已装中间版：根目录 version.json 记录版本，仍能识别已最新
        (self.root / "bridge/version.json").unlink()
        (self.root / ".update-state.json").unlink()
        (self.root / "version.json").write_text(
            json.dumps({"version": "v1"}), encoding="utf-8")
        site = FakeSite(make_zip(package_files("v1")), etag='"v1"')
        status, _ = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertEqual(len(site.urls), 1)

    def test_source_checkout_skipped(self):
        (self.root / ".git").mkdir()
        site = FakeSite(make_zip(package_files("v2")))
        status, _ = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "skipped")
        self.assertEqual(site.methods, [])


if __name__ == "__main__":
    unittest.main()


class LockAndIntegrityTests(unittest.TestCase):
    def setUp(self):
        SelfUpdateTests.setUp(self)
    def tearDown(self):
        self.temp.cleanup()
    def test_second_launch_blocks_while_legacy_update_lock_held(self):
        (self.root / ".update-lock").write_text("123", encoding="utf-8")
        site = FakeSite(make_zip(package_files("v2")), etag='"v2"')
        status, _msg = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "busy")
        self.assertEqual(site.urls, [])

    def test_equal_version_missing_file_repairs(self):
        (self.root / "app/app.js").unlink()
        site = FakeSite(make_zip(package_files("v1")), etag='"v1"')
        status, msg = self_update.update_package(self.root, fetcher=site)
        self.assertTrue((self.root / "app/app.js").is_file())
        self.assertIn("缺失", msg)

    def test_first_install_missing_scripts_and_incomplete_download(self):
        (self.root / self_update.STATE_NAME).unlink()
        (self.root / "app/app.js").unlink()
        site = FakeSite(make_zip(self.old), etag='"v1"')
        self.assertEqual(self_update.update_package(self.root, fetcher=site)[0], "updated")
        self.assertEqual((self.root / "app/app.js").read_bytes(), self.old["app/app.js"])
        broken = FakeSite(make_zip(package_files("v2", drop=("app/app.js",))))
        self.assertEqual(self_update.update_package(self.root, fetcher=broken)[0], "offline")
        self.assertEqual((self.root / "app/app.js").read_bytes(), self.old["app/app.js"])

    def test_partial_backup_does_not_restore_fragment(self):
        from unittest.mock import patch
        copy = self_update.shutil.copyfile
        def fault(src, dest):
            if src == self.root / "app/app.js" and ".update-backup-" in str(dest):
                dest.write_bytes(b"fragment")
                raise OSError(5, "backup EIO")
            return copy(src, dest)
        with patch.object(self_update.shutil, "copyfile", fault):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
        self.assertEqual(status, "offline")
        self.assertNotIn("已回退", msg)
        self.assertFalse((self.root / self_update.JOURNAL_NAME).exists())
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_rollback_failure_blocks_launch_then_recovers(self):
        from unittest.mock import patch
        replace = self_update.os.replace
        def fault(src, dest):
            if dest == self.root / "bridge/manager.py":
                raise PermissionError("locked")
            return replace(src, dest)
        with patch.object(self_update.os, "replace", fault):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
            self.assertEqual(status, "blocked")
            self.assertIn("回退失败", msg)
            self.assertTrue((self.root / self_update.JOURNAL_NAME).exists())
            self.assertEqual(self_update.main(["--root", str(self.root)]), 11)
        _, msg = self_update.update_package(self.root, fetcher=FakeSite(b"",fail=True))
        self.assertIn("已回退", msg)
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_second_launch_cannot_start_half_updated_manager(self):
        from unittest.mock import patch
        replace = self_update.os.replace
        probe = []
        def overlap(src, dest):
            replace(src, dest)
            if dest == self.root / "app/app.js" and not probe:
                probe.append(self_update.main(["--root", str(self.root)]))
        with patch.object(self_update.os, "replace", overlap):
            result = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
        self.assertEqual(result[0], "updated")
        self.assertEqual(probe, [11])
        self.assertIn('if "%UPDATE_CODE%"=="11" goto :fail', (ROOT/"CANoe-Like.bat").read_text())

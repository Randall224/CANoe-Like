import hashlib
import importlib.util
import io
import json
import sys
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "self_update", ROOT / "bridge/self_update.py")
self_update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(self_update)


package_spec = importlib.util.spec_from_file_location("package_bridge", ROOT / "tools/package_bridge.py")
package = importlib.util.module_from_spec(package_spec)
package_spec.loader.exec_module(package)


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
        "bridge/old_only.py": b"# legacy module\n" * 8,
        "docs/SESSION_ASC.md": ("# docs %s\n" % tag).encode() * 8,
    }
    # Use the release packager's real ordering and hash, including non-JS files.
    sources = dict(package.FILES)
    for arc in sources.values():
        files.setdefault(arc, b"# fixture\n")
    for name in drop:
        files.pop(name, None)
    if extra:
        files.update(extra)
    ordered = [(src, arc) for src, arc in sources.items() if arc in files]
    ordered.extend((n, n) for n in files if n not in sources.values())
    with patch.object(package, "FILES", ordered), patch.object(
            package, "payload", lambda name: files[dict(ordered)[name]]):
        files["bridge/version.json"] = package.version_entry()
    return files


def make_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return buf.getvalue()


def version(tag):
    return json.loads(package_files(tag)["bridge/version.json"])["version"]


class FakeSite:
    """Fake manifest and ZIP responses, with a version derived from the ETag."""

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
            try:
                with zipfile.ZipFile(io.BytesIO(self.body)) as z:
                    build = json.loads(z.read("bridge/version.json"))["version"]
            except (zipfile.BadZipFile, KeyError):
                build = version(self.etag.strip('"'))
            info = {"version": build,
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
        # Simulate a prior installation including old_only.py.
        (self.root / ".update-state.json").write_text(json.dumps({
            "version": version("v1"), "sha256": "old", "size": 1,
            "files": sorted(self.old)}), encoding="utf-8")
        # Never touch user files.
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
        self.assertEqual(state["version"], json.loads(new["bridge/version.json"])["version"])
        self.assertEqual(state["files"], sorted(new))
        self.assertFalse((self.root / ".update-journal.json").exists())
        self.assertCountEqual(self.root.glob(".update-*"), [
            self.root / ".update-state.json", self.root / ".update-lock"])

    def test_same_version_only_fetches_version_file(self):
        body = make_zip(package_files("v1"))
        site = FakeSite(body, etag='"v1"')
        status, msg = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertIn("Version %s is current" % version("v1"), msg)
        # Only the small manifest should be fetched.
        self.assertEqual(len(site.urls), 1)
        self.assertTrue(site.urls[0].endswith("/version.json"))

    def test_bad_version_file_falls_back(self):
        site = FakeSite(make_zip(package_files("v2")), bad_version=True)
        status, msg = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "offline")
        self.assertIn("existing version", msg)
        self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                         self.old["bridge/manager.py"])
        self.assert_user_files_kept()

    def test_offline_keeps_existing_version(self):
        status, msg = self_update.update_package(
            self.root, fetcher=FakeSite(b"", fail=True))
        self.assertEqual(status, "offline")
        self.assertIn("existing version", msg)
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
        self.assertIn("rolled back", msg)
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data, name)
        self.assertFalse((self.root / "bridge/new_module.py").exists())
        self.assert_user_files_kept()

    def test_interrupted_update_recovered_on_next_start(self):
        # Simulate interruption with a journal and backup still present.
        backup = self.root / ".update-backup-test"
        (backup / "bridge").mkdir(parents=True)
        (backup / "bridge/manager.py").write_bytes(self.old["bridge/manager.py"])
        (self.root / "bridge/manager.py").write_bytes(b"# half new\n")
        (self.root / "bridge/page_sync.py").write_bytes(b"# added\n")
        (self.root / ".update-journal.json").write_text(json.dumps({
            "backup": backup.name, "added": ["bridge/page_sync.py"],
            "replaced": ["bridge/manager.py"], "deleted": []}), encoding="utf-8")
        status, msg = self_update.update_package(
            self.root, fetcher=FakeSite(b"", fail=True))
        self.assertEqual(status, "offline")
        self.assertIn("rolled back", msg)
        self.assertEqual((self.root / "bridge/manager.py").read_bytes(),
                         self.old["bridge/manager.py"])
        self.assertFalse((self.root / "bridge/page_sync.py").exists())
        self.assertFalse((self.root / ".update-journal.json").exists())

    def test_first_run_same_version_no_download(self):
        (self.root / ".update-state.json").unlink()
        site = FakeSite(make_zip(self.old), etag='"v1"')
        status, _ = self_update.update_package(self.root, fetcher=site)
        self.assertEqual(status, "current")
        self.assertEqual(len(site.urls), 1)  # Current manifest, no archive download.

    def test_zip_entries_within_legacy_updater_whitelist(self):
        # The old updater allowed only the BAT and app/bridge/docs entries.
        # A root version.json used to break this upgrade path.
        import re
        legacy = re.compile(r"^(CANoe-Like\.bat|(app|bridge|docs)/"
                            r"[A-Za-z0-9_.\-]+(/[A-Za-z0-9_.\-]+)*)$")
        for name in package_files("v2"):
            self.assertRegex(name, legacy, name)
        # Keep package entries inside the allowlist.
        spec2 = importlib.util.spec_from_file_location(
            "package_bridge", ROOT / "tools/package_bridge.py")
        pkg = importlib.util.module_from_spec(spec2)
        spec2.loader.exec_module(pkg)
        for _src, arc in pkg.FILES:
            self.assertRegex(arc, legacy, arc)

    def test_legacy_root_version_json_local_state_compatible(self):
        # Recognize the intermediate root version.json format.
        (self.root / "bridge/version.json").unlink()
        (self.root / ".update-state.json").unlink()
        (self.root / "version.json").write_text(
            self.old["bridge/version.json"].decode(), encoding="utf-8")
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
        self.assertIn("missing", msg)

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
        copy = self_update.shutil.copyfile
        def fault(src, dest):
            if src == self.root / "app/app.js" and ".update-backup-" in str(dest):
                dest.write_bytes(b"fragment")
                raise OSError(5, "backup EIO")
            return copy(src, dest)
        with patch.object(self_update.shutil, "copyfile", fault):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
        self.assertEqual(status, "offline")
        self.assertNotIn("rolled back", msg)
        self.assertFalse((self.root / self_update.JOURNAL_NAME).exists())
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_rollback_failure_blocks_launch_then_recovers(self):
        replace = self_update.os.replace
        def fault(src, dest):
            # Keep a genuinely mixed installation: manager stayed old but
            # app.js was replaced and its restoration is also locked.
            if dest == self.root / "bridge/manager.py" or (
                    dest == self.root / "app/app.js" and str(src).endswith(".rollback-tmp")):
                raise PermissionError("locked")
            return replace(src, dest)
        with patch.object(self_update.os, "replace", fault):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
            self.assertEqual(status, "blocked")
            self.assertIn("rollback failed", msg)
            self.assertTrue((self.root / self_update.JOURNAL_NAME).exists())
            self.assertEqual(self_update.main(["--root", str(self.root)]), 11)
        _, msg = self_update.update_package(self.root, fetcher=FakeSite(b"",fail=True))
        self.assertIn("rolled back", msg)
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_second_launch_cannot_start_half_updated_manager(self):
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

    def test_rollback_cleanup_error_with_complete_old_files_allows_start(self):
        replace = self_update.os.replace
        def fault(src, dest):
            if dest == self.root / "bridge/manager.py":
                raise PermissionError("locked")
            return replace(src, dest)
        with patch.object(self_update.os, "replace", fault):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(package_files("v2"))))
        self.assertEqual(status, "offline")
        self.assertIn("content verified", msg)
        self.assertTrue((self.root / self_update.JOURNAL_NAME).exists())
        self.assertEqual(self_update.update_package(self.root, local_only=True)[0], "current")
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_build_list_tracks_packager_and_includes_non_scripts(self):
        self.assertEqual(json.loads(package.version_entry())["files"], [arc for _, arc in package.FILES])
        self.assertEqual(self_update._verified_build(self.root), version("v1"))
        (self.root / "bridge/PCANBasic.dll").write_bytes(b"truncated")
        self.assertIsNone(self_update._verified_build(self.root))

    def test_ordered_manifest_add_remove_and_restart(self):
        future = package_files("v2", extra={"bridge/future.py": b"# new"})
        site = FakeSite(make_zip(future))
        self.assertEqual(self_update.update_package(self.root, fetcher=site)[0], "updated")
        self.assertEqual(self_update.update_package(self.root, fetcher=site)[0], "current")
        self.assertEqual(len(site.urls), 3)
        self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(make_zip(self.old)))[0], "updated")
        self.assertFalse((self.root / "bridge/future.py").exists())
        SelfUpdateTests.assert_user_files_kept(self)

    def test_reject_inconsistent_or_invalid_manifest(self):
        files = package_files("v2")
        info = json.loads(files["bridge/version.json"])
        names = info["files"]
        for invalid in (None, names[:-1], names + [names[0]], names + ["bridge/../mine"],
                        names[::-1], names + ["bridge/version.json"], names * 10):
            with self.subTest(invalid=str(invalid)[:30]):
                files["bridge/version.json"] = json.dumps(dict(info, files=invalid)).encode()
                status, _ = self_update.update_package(self.root, fetcher=FakeSite(make_zip(files)))
                self.assertEqual(status, "offline")
        # Correct digest for a subset cannot authorize an unlisted ZIP entry.
        for bad in (package_files("v2", drop=["app/app.js"]),
                    dict(package_files("v2"), **{"bridge/unlisted.py": b"# unlisted"})):
            self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(make_zip(bad)))[0], "offline")
        for name, data in self.old.items():
            self.assertEqual((self.root / name).read_bytes(), data)

    def test_new_module_name_collision_preserves_user_file(self):
        path = self.root / "bridge/future.py"
        path.write_bytes(b"# local")
        future = package_files("v2", extra={"bridge/future.py": b"# new"})
        self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(make_zip(future)))[0], "offline")
        self.assertEqual(path.read_bytes(), b"# local")

    def test_rollback_uses_previous_manifest_and_preserves_changed_addition(self):
        backup = self.root / ".update-backup-test"
        (backup / "bridge").mkdir(parents=True)
        meta = "bridge/version.json"
        (backup / meta).write_bytes(self.old[meta])
        more = "bridge/future.py"
        new = package_files("v1", extra={more: b"# staged"})
        (self.root / meta).write_bytes(new[meta])
        (self.root / more).write_bytes(b"# local")
        journal = dict(backup=backup.name, added=[more], replaced=[meta], deleted=[],
                       added_sha256={more: hashlib.sha256(new[more]).hexdigest()})
        (self.root / self_update.JOURNAL_NAME).write_text(json.dumps(journal))
        offline = FakeSite(b"", fail=True)
        self.assertEqual(self_update.update_package(self.root, fetcher=offline)[0], "blocked")
        self.assertEqual((self.root / more).read_bytes(), b"# local")
        (self.root / more).unlink()
        status, msg = self_update.update_package(self.root, fetcher=offline)
        self.assertEqual(status, "offline")
        self.assertIn("rolled back", msg)
        self.assertEqual((self.root / meta).read_bytes(), self.old[meta])

    def test_abandoned_journal_is_preserved_only_complete_build_can_start(self):
        path = self.root / self_update.JOURNAL_NAME
        app = self.root / "app/app.js"
        for data in (b"{broken", json.dumps(dict(backup=".update-backup-gone",
                       added=[], replaced=["app/app.js"], deleted=[])).encode()):
            path.write_bytes(data)
            for complete in (True, False):
                content = self.old["app/app.js"] if complete else b"partial"
                app.write_bytes(content)
                for local in (False, False, True):
                    site = FakeSite(b"", fail=True)
                    status, msg = self_update.update_package(self.root, fetcher=site, local_only=local)
                    self.assertEqual(status, "current" if complete else "blocked")
                    self.assertIn("content verified" if complete else "new folder", msg)
                    self.assertEqual(site.urls, [])
                    self.assertEqual(path.read_bytes(), data)
                    self.assertEqual(app.read_bytes(), content)
                    SelfUpdateTests.assert_user_files_kept(self)

    def test_main_utf8_output_survives_cp1252_stdout(self):
        # Redirected cp1252 must not change the exit code.
        (self.root / "app/app.js").write_bytes(b"mixed")
        buffer = io.BytesIO()
        stdout = io.TextIOWrapper(buffer, encoding="cp1252")
        with patch.dict(self_update.os.environ, {"CANOE_NO_UPDATE": "1"}), \
                patch.object(sys, "stdout", stdout):
            self.assertEqual(self_update.main(["--root", str(self.root)]), 11)
        with patch.object(self_update, "update_package", side_effect=OSError("设备 / 数据 Δ")), \
                patch.object(sys, "stdout", stdout):
            self.assertEqual(self_update.main(["--root", str(self.root)]), 11)
        stdout.flush()
        self.assertIn("Automatic update", buffer.getvalue().decode("utf-8"))
        self.assertIn("设备 / 数据 Δ", buffer.getvalue().decode("utf-8"))

    def test_mixed_without_journal_does_not_pass_version_or_offline_checks(self):
        path = self.root / "app/app.js"
        data = package_files("v2")["app/app.js"]
        path.write_bytes(data)
        for site in (FakeSite(b"", fail=True), FakeSite(make_zip(self.old), etag='"v1"'),
                     FakeSite(make_zip(package_files("v2")))):
            self.assertEqual(self_update.update_package(self.root, fetcher=site)[0], "blocked")
            self.assertEqual(path.read_bytes(), data)
        for variable in ("CANOE_NO_UPDATE", "CANOE_SKIP_UPDATE_ONCE"):
            with patch.dict(self_update.os.environ, {variable: "1"}), patch.object(self_update, "_fetch") as fetch:
                self.assertEqual(self_update.main(["--root", str(self.root)]), 11)
                fetch.assert_not_called()
        path.unlink()
        self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(b"", fail=True))[0], "blocked")

    def test_damaged_backup_cannot_replace_mixed_files(self):
        backup = self.root / ".update-backup-test"
        (backup / "app").mkdir(parents=True)
        (backup / "app/app.js").write_bytes(b"fragment")
        path = self.root / self_update.JOURNAL_NAME
        path.write_text(json.dumps(dict(backup=backup.name, added=[], replaced=["app/app.js"], deleted=[])))
        app = self.root / "app/app.js"
        app.write_bytes(b"interrupted")
        status, msg = self_update.update_package(self.root, fetcher=FakeSite(b"", fail=True))
        self.assertEqual(status, "blocked")
        self.assertIn("new folder", msg)
        self.assertEqual(app.read_bytes(), b"interrupted")
        self.assertTrue(backup.exists() and path.exists())

    def test_unlink_failure_keeps_new_build_and_only_retries_same_journal(self):
        path = self.root / self_update.JOURNAL_NAME
        unlink = Path.unlink
        def locked(file, *args, **kwargs):
            if file == path:
                raise PermissionError("occupied")
            return unlink(file, *args, **kwargs)
        new = package_files("v2")
        with patch.object(Path, "unlink", locked):
            status, msg = self_update.update_package(self.root, fetcher=FakeSite(make_zip(new)))
            self.assertEqual(status, "updated")
            self.assertIn("cleanup blocked", msg.lower())
            original = path.read_bytes()
            for _ in range(2):
                self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(b"", fail=True))[0], "current")
                self.assertEqual(path.read_bytes(), original)
        path.write_bytes(b"{broken")
        self.assertEqual(self_update.update_package(self.root, local_only=True)[0], "current")
        self.assertEqual(path.read_bytes(), b"{broken")
        path.write_bytes(original)
        self.assertEqual(self_update.update_package(self.root, fetcher=FakeSite(make_zip(new)))[0], "current")
        self.assertFalse(path.exists())
        for name, content in new.items():
            self.assertEqual((self.root / name).read_bytes(), content)
        SelfUpdateTests.assert_user_files_kept(self)

    def test_launcher_does_not_skip_validation_on_pinned_or_restarted_copy(self):
        bat = (ROOT / "CANoe-Like.bat").read_text()
        self.assertIn('if defined UPDATE_FLAG set "CANOE_NO_UPDATE=1"', bat)
        self.assertNotIn("if defined CANOE_SKIP_UPDATE_ONCE goto :update_done", bat)
        self.assertIn('if not "%UPDATE_CODE%"=="0" goto :invalid_package', bat)
        self.assertIn("if errorlevel 1 goto :no_update_tmp", bat)


if __name__ == "__main__":
    unittest.main()

import contextlib
import importlib.util
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = load_module("bridge/launcher_check.py", "launcher_check")
package = load_module("tools/package_bridge.py", "package_bridge")
shortcut = load_module("bridge/launcher_shortcut.py", "launcher_shortcut")


class LauncherTests(unittest.TestCase):
    def test_probe_distinguishes_missing_and_broken_imports(self):
        def importer(name):
            if name == "can":
                raise ModuleNotFoundError("no can")
            if name == "websockets":
                raise OSError("bad dependency")

        self.assertEqual(check.probe(importer), [
            ("python-can", "ModuleNotFoundError", "no can"),
            ("websockets", "OSError", "bad dependency"),
        ])

    def test_ready_candidate_returns_success_and_identifies_python(self):
        with patch.object(sys, "argv", ["launcher_check", "--report"]), \
             patch.object(check.importlib, "import_module"), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(check.main(), 0)
        self.assertIn(sys.executable, output.getvalue())
        self.assertIn("[OK] Core dependencies", output.getvalue())

    def test_old_python_and_missing_dependencies_have_different_codes(self):
        with patch.object(sys, "argv", ["launcher_check", "--probe"]):
            with patch.object(sys, "version_info", (3, 8)):
                self.assertEqual(check.main(), 2)
            with patch.object(check, "probe", return_value=["missing"]):
                self.assertEqual(check.main(), 3)

    def test_windows_package_is_reproducible_and_strict(self):
        with tempfile.TemporaryDirectory() as temp:
            a = Path(temp) / "a.zip"
            b = Path(temp) / "b.zip"
            package.build(a)
            package.build(b)
            self.assertEqual(a.read_bytes(), b.read_bytes())
            package.verify(a)
            with zipfile.ZipFile(a) as archive:
                launch = archive.read("CANoe-Like.bat")
                self.assertFalse(launch.startswith(b"\xef\xbb\xbf"))
                self.assertTrue(launch.endswith(b"\r\n"))
                self.assertNotIn(b"\n", launch.replace(b"\r\n", b""))
                self.assertIn("bridge/launcher_check.py", archive.namelist())
                self.assertIn("bridge/launcher_shortcut.py", archive.namelist())
                self.assertIn("app/CANoe-Like.ico", archive.namelist())
                icon = archive.read("app/CANoe-Like.ico")
                self.assertTrue(icon.startswith(b"\x00\x00\x01\x00"))
            with zipfile.ZipFile(a, "a") as archive:
                archive.writestr("unexpected.py", b"")
            with self.assertRaisesRegex(ValueError, "Unexpected"):
                package.verify(a)



class ShortcutTests(unittest.TestCase):
    def make_root(self, temp):
        root = Path(temp)
        (root / "CANoe-Like.bat").write_text("@echo off\n", encoding="utf-8")
        (root / "app").mkdir()
        (root / "app" / "CANoe-Like.ico").write_bytes(b"\x00\x00\x01\x00")
        return root

    def test_creates_once_and_respects_deletion(self):
        with tempfile.TemporaryDirectory() as temp:
            root = self.make_root(temp)
            calls = []
            def creator(lnk, target, icon, workdir):
                calls.append((lnk, target, icon, workdir))
                Path(lnk).write_bytes(b"lnk")
                return True
            self.assertTrue(shortcut.ensure_shortcut(root, "win32", creator))
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][1], root.resolve() / "CANoe-Like.bat")
            self.assertEqual(calls[0][2], root.resolve() / "app" / "CANoe-Like.ico")
            # second launch: no recreation; user deletes it: still no recreation
            self.assertTrue(shortcut.ensure_shortcut(root, "win32", creator))
            (root / shortcut.SHORTCUT_NAME).unlink()
            self.assertFalse(shortcut.ensure_shortcut(root, "win32", creator))
            self.assertEqual(len(calls), 1)

    def test_moved_folder_recreates_and_failures_never_raise(self):
        with tempfile.TemporaryDirectory() as temp:
            root = self.make_root(temp)
            (root / shortcut.STATE_NAME).write_text(
                '{"root": "C:/old/place"}', encoding="utf-8")
            def creator(lnk, target, icon, workdir):
                Path(lnk).write_bytes(b"lnk")
                return True
            self.assertTrue(shortcut.ensure_shortcut(root, "win32", creator))
            (root / shortcut.STATE_NAME).write_text(
                '{"root": "C:/old/place"}', encoding="utf-8")
            def boom(*args):
                raise OSError("no powershell")
            self.assertFalse(shortcut.ensure_shortcut(root, "win32", boom))
            self.assertFalse(shortcut.ensure_shortcut(root, "linux", creator))


if __name__ == "__main__":
    unittest.main()

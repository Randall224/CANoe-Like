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
                launch = archive.read("start_realtime.bat")
                self.assertFalse(launch.startswith(b"\xef\xbb\xbf"))
                self.assertTrue(launch.endswith(b"\r\n"))
                self.assertNotIn(b"\n", launch.replace(b"\r\n", b""))
                self.assertIn("bridge/launcher_check.py", archive.namelist())
            with zipfile.ZipFile(a, "a") as archive:
                archive.writestr("unexpected.py", b"")
            with self.assertRaisesRegex(ValueError, "Unexpected"):
                package.verify(a)


if __name__ == "__main__":
    unittest.main()

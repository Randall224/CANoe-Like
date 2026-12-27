#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Check the official manifest and update only managed files on startup.
Validate contents, back up and journal changes before replacing files.
Roll back interrupted writes. Start offline only from a verified build.
The BAT runs temporary copies to avoid Windows self-replacement locks.
Exit 10 relaunches the new BAT. Exit 11 blocks startup."""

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
VERSION_NAME = "bridge/version.json"  # Keep metadata under bridge/ for compatibility with older updaters.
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
# Frozen order for historical builds without a manifest. New builds provide their own.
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
    """Use UTF-8 for Windows terminals and redirected output, including paths and driver errors."""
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
    """Fetch from the official HTTPS origin. Return status, lowercase headers, body and final URL."""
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
    """Validate the complete ZIP before installation. Return sorted staged entries."""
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
    # Check key files for truncated or unexpected content.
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
    """Verify installed or proposed rollback contents. The build fingerprint detects mixed files, not authenticity."""
    def path(name):
        return (backup if name in restore else root) / name

    digest = hashlib.sha256()
    try:
        meta = path(VERSION_NAME)
        if VERSION_NAME in removed or not meta.exists():
            if "version.json" in removed:
                return None
            meta = path("version.json")  # Intermediate release.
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
    """Restore the journaled backup and undo verified additions."""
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
        # Validate the complete rollback set before touching installed files.
        entries = restore + journal["added"]
        if (len(set(entries)) != len(entries)
                or not _verified_build(root, backup, set(restore), journal["added"])):
            raise UpdateError("Journal or backup cannot restore a complete build")
    # Undo only verified additions that the user has not modified.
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
    """Install staged files using a verified backup and a rollback journal."""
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
    # A verified install must not roll back on cleanup failure.
    try:
        (root / JOURNAL_NAME).unlink()
    except OSError:
        return True, journal  # Retry cleanup only for this journal.
    shutil.rmtree(backup, ignore_errors=True)
    return True, None


def _is_package_layout(root):
    root = Path(root)
    return ((root / "app/index.html").is_file()
            and (root / "bridge/manager.py").is_file()
            and (root / "CANoe-Like.bat").is_file()
            and not (root / ".git").exists())


def _local_version(root, state):
    # Support the intermediate root manifest location.
    for name in (VERSION_NAME, "version.json"):
        version = _read_json(Path(root) / name).get("version")
        if isinstance(version, str) and version:
            return version
    version = state.get("version")
    return version if isinstance(version, str) and version else None


def update_package(root, timeout=2.5, download_timeout=10.0, fetcher=None, origin=OFFICIAL_ORIGIN,
                   local_only=False):
    # A Windows byte lock alone does not guard reentry within one process.
    # Guard each directory here as well as locking across processes.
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
    """Return (status, message) after a local check and optional update.
    Skip downloading the ZIP if version and contents match. Offline fallback requires
    a verified local copy. Both busy and blocked prevent launch.
    Inject fetcher(method, url, headers, timeout) for local tests.
    """
    root = Path(root)
    source = (root / "index.html").is_file() and (root / "tools/package_bridge.py").is_file()
    if source and not (root / "app").exists():
        return "skipped", "Source checkout. Skipping automatic updates."
    if (root / ".git").exists():
        local_only = True  # Do not install updates inside a source repository.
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
            # Retry only the journal previously verified as complete.
            try:
                if (state.get("version") == verified and state.get("pending_cleanup")
                        and _sha256(path.read_bytes()) == state["pending_cleanup"]):
                    if local_only:
                        return "current", "Local %s content verified. Journal cleanup pending next normal startup" % verified
                    path.unlink()  # Delayed cleanup removes only a confirmed journal.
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
    # Keep the version check short when offline or current.
    # Use a longer timeout for the archive download.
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
        # Allow same-version repairs for missing files only.
        manifest = sorted(set(REQUIRED).union(state.get("files") or []))
        missing = [f for f in manifest if f != VERSION_NAME and not (root / f).is_file()]
        if not missing and verified:
            return "current", prefix + "Version %s is current" % remote
        if missing:
            prefix += "Package files missing (%s). Repairing. " % ", ".join(missing[:3])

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
            # Never overwrite mixed or unknown content during repair.
            if local != remote or any(
                    (root / n).exists() and (root / n).read_bytes() != (stage / n).read_bytes()
                    for n in new_files):
                return "blocked", "Local package not verified. " + RESCUE
        old_files = []
        if verified:
            previous = _build_files(_read_json(root / VERSION_NAME))
            managed = set(previous) | {VERSION_NAME, "version.json", "bridge/page_sync.py"}
            # The manifest verifies contents. Deletion still requires previous ownership.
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

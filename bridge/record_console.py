"""Manager-owned Classic Rx recording. Shared by local UI and terminal."""
from contextlib import contextmanager
import os
from pathlib import Path
import secrets
import stat
import sys
import threading
import time

from asc_record import Recorder

from driver_errors import Diagnostic, detail_arg, wire


def check_linux_mount(parent):
    mounts = [m.split() for m in Path('/proc/self/mountinfo').read_text().splitlines()]
    def mountpoint(m):
        return Path(m[4].replace(r'\040', ' ').replace(r'\011', '\t').replace(r'\012', '\n').replace(r'\134', chr(92)))
    mount = max((m for m in mounts if mountpoint(m) in (parent, *parent.parents)), key=lambda m: len(m[4]))
    if mount[mount.index('-')+1] not in ('ext4', 'xfs', 'btrfs', 'overlay') or mountpoint(mount) == parent:
        raise ValueError(Diagnostic("record_directory", 'unsupported mount'))


@contextmanager
def destination(base=None):
    name = 'CANoe-Rx-' + secrets.token_hex(10)
    if sys.platform == 'win32':
        if base is not None:
            raise ValueError(Diagnostic('windows_destination_is_fixed', 'Windows destination is fixed'))
        from win_record_store import session
        with session(name) as root:
            yield root
        return
    if sys.platform != 'linux':
        raise ValueError(Diagnostic('record_unsupported_platform', 'unsupported platform'))
    import pwd
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    parent = Path(base) if base else home
    if Path(__file__).resolve().parents[1] in (parent, *parent.parents):
        raise ValueError(Diagnostic('record_output_inside_app', 'output must be outside the manager web root'))
    if (not parent.is_absolute() or parent.resolve(strict=True) != parent
            or parent != home and parent.parent not in (home, Path('/workspace'))
            or parent.stat().st_uid != os.getuid()
            or stat.S_IMODE(parent.stat().st_mode) != 0o700):
        raise ValueError(Diagnostic('record_parent_not_private', 'need a private local 0700 parent under home or /workspace'))
    for p in (parent, *parent.parents):
        if (p/'.git').is_file() or (p/'.git/HEAD').exists() or p.stat().st_mode & 0o022:
            raise ValueError(Diagnostic('record_repository_or_writable_ancestor', 'repository or writable ancestor'))
    check_linux_mount(parent)
    root = parent / name
    root.mkdir(mode=0o700)
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        pinned = Path('/proc/self/fd') / str(fd)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700 or pinned.resolve() != root:
            raise ValueError(Diagnostic('record_unsafe_directory', 'unsafe directory'))
        yield pinned
    finally:
        os.close(fd)


def read_line():
    """Only the local child console reads commands, never the socket."""
    if os.name == 'nt':
        import msvcrt
        buf = ''
        while True:
            if not msvcrt.kbhit():
                time.sleep(.05)
                continue
            key = msvcrt.getwche()
            if key == '\r':
                yield buf
                buf = ''
            elif key == '\b':
                buf = buf[:-1]
            elif key.isprintable():
                buf = (buf + key)[:64]
    else:
        import select
        while True:
            if select.select([sys.stdin], [], [], .05)[0]:
                line = sys.stdin.readline(128)
                if not line:
                    raise EOFError(Diagnostic('record_terminal_closed', 'terminal closed'))
                yield line.rstrip()
            else:
                yield None


def notify(*args):
    # stderr is inherited by the operator, not the manager's HTTP log buffer.
    print('[ASC]', *args, file=sys.stderr, flush=True)


class Interval:
    """The bridge handoff lock defines the first included and first excluded Rx."""
    def __init__(self, session, recorder):
        self.session = session
        self.rec = recorder
        self.start = None

    def healthy(self):
        s = self.session
        return (s.state == 'open' and not s.record_closed.is_set() and
                all(c.state == 'open' and not c.stop_flag.is_set() and c.thread and
                    c.thread.is_alive() for c in s.channels))

    def errors(self):
        return [(c.errors, c.recv_errors) for c in self.session.channels]

    def attach(self):
        s = self.session
        with s._handoff_lock:
            if not self.healthy() or s.rx_recorder is not None:
                raise RuntimeError(Diagnostic("record_session", 'session unavailable'))
            self.baseline = self.errors()
            self.start = [c.total for c in s.channels]
            s.rx_recorder = self.rec

    def detach(self, requested):
        s = self.session
        with s._handoff_lock:
            attached = s.rx_recorder is self.rec
            if attached:
                s.rx_recorder = None
            ok = attached and requested and self.healthy() and self.errors() == self.baseline
            counts = [c.total-n for c,n in zip(s.channels,self.start or [])]
        return counts, ok


def capture(s, commands, directory):
    with destination(directory) as root:
        folder = root.resolve()
        rec = Recorder(root, len(s.channels))
        interval = Interval(s, rec)
        requested = False
        try:
            interval.attach()
            notify('RECORDING', interval.start, folder, '- STOP + Enter to stop recording and stay connected')
            last = time.monotonic()
            for cmd in commands:
                if not interval.healthy() or rec.error or interval.errors() != interval.baseline:
                    break
                if cmd == 'STOP':
                    requested = True
                    break
                if time.monotonic()-last >= 1:
                    notify('RX', rec.accepted, 'queue', rec.queue.qsize())
                    last = time.monotonic()
        finally:
            counts, ok = interval.detach(requested)
            try:
                if ok:
                    notify('FINALIZING', counts, '- Stay connected during verification')
            finally:
                path = rec.finish(interval.start, counts, ok)
        notify('VERIFIED', counts, folder / path.name)


def run(s, base):
    try:
        commands = read_line()
        while not s.record_closed.is_set():
            # A line left in the console cannot authorize a later interval/session.
            key = 'START ' + secrets.token_hex(3)
            notify('OFF - current session Rx only. Type', key, 'then press Enter')
            for cmd in commands:
                if s.record_closed.is_set():
                    return
                if cmd == key:
                    break
            else:
                return
            try:
                capture(s, commands, base)
            except Exception as exc:
                notify('INCOMPLETE - completion unconfirmed', str(exc))
    except Exception:
        notify('OFF - terminal unavailable')


def enable(s, base):
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise RuntimeError(Diagnostic('record_no_interactive_console', 'no interactive console'))
    threading.Thread(target=run, args=(s, base), daemon=True).start()


def choose_target(closed):
    """Only the native dialog can supply the destination. Never read a web path."""
    import json
    import subprocess
    # Tk owns the main thread of a short-lived process, not the bridge event loop.
    with subprocess.Popen([sys.executable, __file__, '--save-as'], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, close_fds=True) as proc:
        while True:
            try:
                data, _ = proc.communicate(timeout=.2)
                break
            except subprocess.TimeoutExpired:
                if closed.is_set():
                    proc.terminate()
                    return None
        if proc.returncode:
            raise RuntimeError(Diagnostic("cannot_open_save_as_check_python", 'Cannot open Save As. Check Python Tcl/Tk and the local desktop.'))
        name = json.loads(data)
        return Path(name) if name else None


def save_copy(source, target, closed):
    """Copy only the verified ASC, publish in the chosen folder without replacing."""
    import json
    import shutil
    from asc_record import create, file_digest, sync
    if not target.is_absolute() or target.suffix.lower() != '.asc':
        raise ValueError(Diagnostic("choose_a_local_asc_filename", 'Choose a local .asc filename'))
    if sys.platform == 'win32':
        import ctypes
        if (len(target.drive) != 2 or ':' in target.name
                or ctypes.windll.kernel32.GetDriveTypeW(target.anchor) != 3):
            raise ValueError(Diagnostic("choose_a_fixed_local_disk", 'Choose a fixed local disk'))
    folder = target.parent
    if sys.platform == 'linux':
        check_linux_mount(folder)
    if (folder.resolve(strict=True) != folder or Path(__file__).resolve().parents[1] in target.parents
            or any((d/'.git').is_file() or (d/'.git/HEAD').exists() for d in target.parents)):
        raise ValueError(Diagnostic("choose_a_local_folder_outside_the", 'Choose a local folder outside the app, repository and linked directories'))
    if target.exists():
        raise FileExistsError(Diagnostic("file_already_exists_choose_another_name", 'File already exists. Choose another name.'))
    expected = json.loads((source.parent/'verify.json').read_bytes())['sha256']
    stage = folder / ('.canoe-' + secrets.token_hex(12) + '.part')
    out = create(stage)
    try:
        with out, source.open('rb') as src:
            shutil.copyfileobj(src, out, 256 * 1024)
            sync(out)
        if file_digest(stage) != expected or closed.is_set():
            raise OSError(Diagnostic("disconnected_or_copy_verification_failed", 'Disconnected or copy verification failed'))
        if sys.platform == 'win32':
            from win_record_store import publish_new
            publish_new(stage, target)
        else:
            os.link(stage, target, follow_symlinks=False)
    finally:
        stage.unlink(missing_ok=True)


def collect(session, controls, report):
    """Only RESUME re-attaches. STOP seals the writer until explicit export."""
    import queue
    with destination(os.environ.get('CANOE_ASC_PARENT')) as root:
        verified = None
        rec = Recorder(root, len(session.channels))
        gate = Interval(session, rec)
        total = [0] * len(session.channels)
        state = 'NEW'
        cmd = 'record_start'
        try:
            while gate.healthy() and not rec.error:
                if state == 'RECORDING' and gate.errors() != gate.baseline:
                    break
                if ((state == 'NEW' and cmd == 'record_start') or
                        (state == 'PAUSED' and cmd == 'record_resume')):
                    gate.attach()
                    state = 'RECORDING'
                    last = time.monotonic()
                    report(state, total)
                elif state == 'RECORDING' and cmd in ('record_pause', 'record_stop'):
                    counts, ok = gate.detach(True)
                    total = [a+b for a,b in zip(total, counts)]
                    if not ok or total != rec.accepted:
                        break
                    end = [a+b for a,b in zip(gate.start, counts)]
                    rec.intervals.append(dict(start_rx=gate.start, end_rx=end))
                    state = 'PAUSED'
                    if cmd == 'record_pause':
                        report(state, total)
                if state == 'PAUSED' and cmd == 'record_stop':
                    if not any(total):
                        raise RuntimeError(Diagnostic("no_frames_to_export", 'No frames to export'))
                    rec.seal()
                    state = 'STOPPED'
                    report(state, total)
                elif state == 'STOPPED' and cmd == 'record_export':
                    cmd = None
                    try:
                        target = choose_target(session.record_closed)
                    except (OSError, RuntimeError, ValueError) as exc:
                        report('STOPPED', total, **wire(exc))
                        continue
                    if not target:
                        report('STOPPED', total, message='Canceled. Export is still available.', code='export_canceled', args=[])
                        continue
                    report('FINALIZING', total)
                    try:
                        if verified is None:
                            verified = rec.export(rec.intervals[0]['start_rx'])
                        save_copy(verified, target, session.record_closed)
                    except (OSError, RuntimeError, ValueError) as exc:
                        # Runs are available only while this session remains open.
                        failure = Diagnostic('export_failed',
                                             'Export failed. Stay connected, resolve the problem and retry: %s',
                                             detail_arg(exc))
                        report('STOPPED', total, **wire(failure))
                        continue
                    report('VERIFIED', total, target)
                    return
                if state == 'RECORDING' and time.monotonic()-last >= 1:
                    report('RX', rec.accepted)
                    last = time.monotonic()
                try:
                    cmd = controls.get(timeout=.1)
                except queue.Empty:
                    cmd = None
            raise RuntimeError(rec.error or Diagnostic("channel_interrupted_or_receive_count_mismatch", 'Channel interrupted or receive count mismatch'))
        finally:
            if state == 'RECORDING':
                gate.detach(False)
            rec.close()


async def record_local(session, controls):
    import asyncio
    import json
    loop = asyncio.get_running_loop()
    updates = asyncio.Queue()

    def enqueue(message):
        if message['state'] != 'RX' or updates.empty():
            updates.put_nowait(message)

    def report(state, counts, path=None, **detail):
        update = dict(type='record', state=state, count=sum(counts), **detail)
        if path:
            update['path'] = str(path)
        loop.call_soon_threadsafe(enqueue, update)

    def worker():
        try:
            collect(session, controls, report)
        except Exception as exc:
            loop.call_soon_threadsafe(enqueue, dict(type='record', state='FAILED', **wire(exc)))

    loop.run_in_executor(None, worker)
    try:
        while True:
            result = await updates.get()
            await session.ws.send(json.dumps(result))
            if result['state'] in ('VERIFIED', 'FAILED'):
                return
    except asyncio.CancelledError:
        # Do not wait for the export worker during disconnect.
        controls.put_nowait('record_stop') if not controls.full() else None
        raise


if __name__ == '__main__' and sys.argv[1:] == ['--save-as']:
    import json
    import tkinter as tk
    from tkinter import filedialog
    window = tk.Tk()
    window.withdraw()
    window.attributes('-topmost', True)
    name = filedialog.asksaveasfilename(parent=window, title='CANoe Like - Save ASC',
        initialfile='Receive.asc', initialdir=str(Path.home()), defaultextension='.asc',
        filetypes=[('CAN ASCII', '*.asc')])
    window.destroy()
    print(json.dumps(name or ''))

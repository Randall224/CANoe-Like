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


@contextmanager
def destination(base=None):
    name = 'CANoe-Rx-' + secrets.token_hex(10)
    if sys.platform == 'win32':
        if base is not None:
            raise ValueError('Windows destination is fixed')
        from win_record_store import session
        with session(name) as root:
            yield root
        return
    if sys.platform != 'linux':
        raise ValueError('unsupported platform')
    import pwd
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    parent = Path(base) if base else home
    if Path(__file__).resolve().parents[1] in (parent, *parent.parents):
        raise ValueError('output must be outside the manager web root')
    if (not parent.is_absolute() or parent.resolve(strict=True) != parent
            or parent != home and parent.parent not in (home, Path('/workspace'))
            or parent.stat().st_uid != os.getuid()
            or stat.S_IMODE(parent.stat().st_mode) != 0o700):
        raise ValueError('need a private local 0700 parent under home or /workspace')
    for p in (parent, *parent.parents):
        if (p/'.git').is_file() or (p/'.git/HEAD').exists() or p.stat().st_mode & 0o022:
            raise ValueError('repository or writable ancestor')
    mounts = [m.split() for m in Path('/proc/self/mountinfo').read_text().splitlines()]
    mount = max((m for m in mounts if Path(m[4]) in (parent, *parent.parents)), key=lambda m: len(m[4]))
    if mount[mount.index('-')+1] not in ('ext4', 'xfs', 'btrfs', 'overlay') or Path(mount[4]) == parent:
        raise ValueError('unsupported mount')
    root = parent / name
    root.mkdir(mode=0o700)
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        pinned = Path('/proc/self/fd') / str(fd)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700 or pinned.resolve() != root:
            raise ValueError('unsafe directory')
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
                    raise EOFError('terminal closed')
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
                raise RuntimeError('session unavailable')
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


def capture(s, commands, directory, report=notify):
    with destination(directory) as root:
        folder = root.resolve()
        rec = Recorder(root, len(s.channels))
        interval = Interval(s, rec)
        requested = False
        try:
            interval.attach()
            report('RECORDING', interval.start, folder, '· STOP + Enter 停止录制，保持连接')
            last = time.monotonic()
            for cmd in commands:
                if not interval.healthy() or rec.error or interval.errors() != interval.baseline:
                    break
                if cmd == 'STOP':
                    requested = True
                    break
                if time.monotonic()-last >= 1:
                    report('RX', rec.accepted, 'queue', rec.queue.qsize())
                    last = time.monotonic()
        finally:
            counts, ok = interval.detach(requested)
            try:
                if ok:
                    report('FINALIZING', counts, '· 校验期间请勿断开')
            finally:
                path = rec.finish(interval.start, counts, ok)
        report('VERIFIED', counts, folder / path.name)


def run(s, base):
    try:
        commands = read_line()
        while not s.record_closed.is_set():
            # A line left in the console cannot authorize a later interval/session.
            key = 'START ' + secrets.token_hex(3)
            notify('OFF · 仅录当前会话接收数据 · 输入', key, '后回车')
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
                notify('INCOMPLETE · 未确认完成', str(exc))
    except Exception:
        notify('OFF · 终端不可用')


def enable(s, base):
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise RuntimeError('no interactive console')
    threading.Thread(target=run, args=(s, base), daemon=True).start()


async def record_local(session, stop):
    """One owner socket. File I/O and the merge stay off the bridge loop."""
    import asyncio
    import json
    loop = asyncio.get_running_loop()
    updates = asyncio.Queue()

    def commands():
        while not stop.wait(.05):
            yield None
        yield 'STOP'

    def enqueue(message):
        if message['state'] != 'RX' or updates.empty():
            updates.put_nowait(message)

    def report(state, counts, *details):
        message = dict(type='record', state=state, count=0 if state == 'RECORDING' else sum(counts))
        if state == 'VERIFIED':
            message['path'] = str(details[0])
        loop.call_soon_threadsafe(enqueue, message)

    def worker():
        try:
            capture(session, commands(), os.environ.get('CANOE_ASC_PARENT'), report)
        except Exception as exc:
            loop.call_soon_threadsafe(updates.put_nowait, dict(
                type='record', state='FAILED', message=str(exc)))

    loop.run_in_executor(None, worker)
    while True:
        result = await updates.get()
        await session.ws.send(json.dumps(result))
        if result['state'] in ('VERIFIED', 'FAILED'):
            return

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


def capture(s, commands, directory):
    with destination(directory) as root:
        folder = root.resolve()
        rec = Recorder(root, len(s.channels))
        interval = Interval(s, rec)
        requested = False
        try:
            interval.attach()
            notify('RECORDING', interval.start, folder, '· STOP + Enter 停止录制，保持连接')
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
                    notify('FINALIZING', counts, '· 校验期间请勿断开')
            finally:
                path = rec.finish(interval.start, counts, ok)
        notify('VERIFIED', counts, folder / path.name)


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


def collect(session, controls, report):
    """Only RESUME re-attaches. STOP seals the writer until explicit export."""
    import queue
    with destination(os.environ.get('CANOE_ASC_PARENT')) as root:
        folder = root.resolve()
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
                        raise RuntimeError('没有收到可导出的报文')
                    rec.seal()
                    state = 'STOPPED'
                    report(state, total)
                elif state == 'STOPPED' and cmd == 'record_export':
                    report('FINALIZING', total)
                    path = rec.export(rec.intervals[0]['start_rx'])
                    report('VERIFIED', total, folder / path.name)
                    return
                if state == 'RECORDING' and time.monotonic()-last >= 1:
                    report('RX', rec.accepted)
                    last = time.monotonic()
                try:
                    cmd = controls.get(timeout=.1)
                except queue.Empty:
                    cmd = None
            raise RuntimeError(rec.error or '通道中断或接收计数异常')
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

    def report(state, counts, path=None):
        message = dict(type='record', state=state, count=sum(counts))
        if path:
            message['path'] = str(path)
        loop.call_soon_threadsafe(enqueue, message)

    def worker():
        try:
            collect(session, controls, report)
        except Exception as exc:
            loop.call_soon_threadsafe(enqueue, dict(type='record', state='FAILED', message=str(exc)))

    loop.run_in_executor(None, worker)
    while True:
        result = await updates.get()
        await session.ws.send(json.dumps(result))
        if result['state'] in ('VERIFIED', 'FAILED'):
            return

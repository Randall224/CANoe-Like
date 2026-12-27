"""One local Classic Rx interval. No network, device, file-selection or playback API."""
import hashlib
import heapq
import itertools
import json
import os
import queue
import secrets
import shutil
import struct
import tempfile
import threading

if __package__:
    from .driver_errors import Diagnostic, reason_text
else:
    from driver_errors import Diagnostic, reason_text

# Same ordered run format and ASC spelling as the verified offline export.
ROW = struct.Struct('<QII4B8s')
RUN, PAGE, MAX = 65536, 512, 4194304
RESERVE = 256 << 20
HEADER = b'base hex timestamps absolute\r\nno internal events logged\r\n'


def need(root, size):
    if os.name == 'nt':
        from win_record_store import available
        free = available(root)
    else:
        free = shutil.disk_usage(root).free
    if free < RESERVE + size + (1 << 20):
        raise OSError(Diagnostic("record_space", 'insufficient space including 256 MiB reserve'))


def put_bytes(f, data):
    if f.write(data) != len(data):
        raise OSError(Diagnostic("record_write", 'short write'))


def sync(f):
    f.flush()
    os.fsync(f.fileno())


def create(path):
    return open(path, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600))


def exclusive(path, data):
    with create(path) as f:
        put_bytes(f, data)
        sync(f)


def row(seq, item):
    ch, ident, ext = item['ch'], item['id'], item['ext']
    dlc, data = item['dlc'], bytes(item['data'])
    stamp = round(item['t'] * 1000000)
    if (item['type'] != 'frame' or item['dir'] != 'Rx'
            or item['fd'] or item.get('brs') or item.get('rtr') or item.get('_rtr')
            or not 0 <= ch < 8 or not 0 <= ident <= (0x1fffffff if ext else 0x7ff)
            or not 0 <= stamp < 2**52 or dlc != len(data) or dlc > 8):
        raise ValueError(Diagnostic("record_frame", 'expected Classic Rx data frame'))
    return stamp, seq, ident, ch+1, int(ext), dlc, 0, data


def asc_line(item):
    us, _, ident, channel, ext, dlc, _, data = item
    key = f'{ident:03X}' + ('x' if ext else '')
    payload = ' ' + data[:dlc].hex(' ').upper() if dlc else ''
    return f'{us//1000000}.{us%1000000:06d} {channel} {key} Rx d {dlc}{payload}\r\n'.encode('ascii')


def chunks(f, digest):
    f.seek(0)
    actual = hashlib.sha256()
    for data in iter(lambda: f.read(ROW.size), b''):
        actual.update(data)
        yield ROW.unpack(data)
    if actual.digest() != digest:
        raise ValueError(Diagnostic("record_sort_changed", 'sort run changed'))


def file_digest(path):
    result = hashlib.sha256()
    with path.open('rb') as f:
        for data in iter(lambda: f.read(65536), b''):
            result.update(data)
    return result.hexdigest()


def publish(stage, final):
    if os.name == 'nt':
        from win_record_store import publish_new
        publish_new(stage, final)
    else:
        os.link(stage, final, follow_symlinks=False)


class Recorder:
    """One writer. Only explicit detachment can authorize publication."""
    def __init__(self, root, channels):
        if not 1 <= channels <= 8:
            raise ValueError(Diagnostic("record_invalid_channel_count", "invalid channel count"))
        self.root = root
        self.queue = queue.Queue(16384)
        self.lock = threading.Lock()
        self.closing = threading.Event()
        self.error = None
        self.accepted = [0] * channels
        self.runs = []
        self.intervals = []
        self._published = None
        self.writer = threading.Thread(target=self._write, daemon=True)
        exclusive(root/'STATUS.txt', b'INCOMPLETE unless Receive.asc exists AND matches verify.json.\r\n'
                  b'Never import .part files. A digest checks content, not power-loss durability.\r\n')
        need(root, RUN * (ROW.size + 64))
        self.writer.start()

    def offer(self, ch, item):
        # Never block a bridge reader on disk or on a full queue.
        with self.lock:
            if self.error or self.closing.is_set():
                return False
            try:
                seq = sum(self.accepted) + 1
                if seq > MAX:
                    raise ValueError(Diagnostic("record_limit", 'frame limit'))
                if not 0 <= ch < len(self.accepted) or ch != item['ch']:
                    raise ValueError(Diagnostic("record_channel", 'channel mismatch'))
                self.queue.put_nowait(row(seq, item))
                self.accepted[ch] += 1
                return True
            except queue.Full:
                self.error = Diagnostic("record_queue", 'recording queue full')
            except Exception as exc:
                self.error = reason_text(exc) or Diagnostic('record_bad_frame', 'bad frame')
            return False

    def _spill(self, batch):
        need(self.root, ROW.size * len(batch) + 64 * sum(self.accepted))
        f = tempfile.TemporaryFile(dir=self.root)
        try:
            batch.sort()
            buf = b''.join(ROW.pack(*r) for r in batch)
            put_bytes(f, buf)
            f.flush()
            self.runs.append((f, hashlib.sha256(buf).digest()))
        except BaseException:
            f.close()
            raise

    def _write(self):
        batch = []
        try:
            while not self.error:
                try:
                    batch.append(self.queue.get(timeout=.05))
                except queue.Empty:
                    if self.closing.is_set() and self.queue.empty():
                        if batch:
                            self._spill(batch)
                        return
                    continue
                if len(batch) == RUN:
                    self._spill(batch)
                    batch.clear()
                elif len(batch) % 4096 == 0 and batch:
                    need(self.root, ROW.size * len(batch) + 64 * sum(self.accepted))
        except Exception as exc:
            self.error = reason_text(exc) or Diagnostic('record_writer_failed', 'writer failed')

    def seal(self):
        """Detach first. Join the writer and flush every run before reporting STOPPED."""
        with self.lock:
            if self.closing.is_set():
                raise RuntimeError(Diagnostic('record_already_stopped', 'already stopped'))
            self.closing.set()
        self.writer.join()
        if self.error:
            raise RuntimeError(self.error)
        for f, _ in self.runs:
            sync(f)

    def close(self):
        self.closing.set()
        self.writer.join()
        for f, _ in self.runs:
            f.close()

    def finish(self, start, bridge, normal):
        try:
            self.seal()
            if not normal or not any(bridge) or bridge != self.accepted or len(start) != len(bridge):
                raise RuntimeError(Diagnostic("record_interval", 'aborted, disconnected, no Rx data or count mismatch'))
            return self.export(start)
        finally:
            self.close()

    def export(self, baseline):
        if not self.closing.is_set() or self.writer.is_alive() or self.error:
            raise RuntimeError(Diagnostic('record_not_sealed', 'recording not sealed'))
        final = self.root / 'Receive.asc'
        receipt = self.root / 'verify.json'
        if self._published is None:
            stage = self.root / ('Receive-' + secrets.token_hex(12) + '.part')
            out = create(stage)
            try:
                with out:
                    manifest = self._write_asc(out, baseline)
                if file_digest(stage) != json.loads(manifest)['sha256']:
                    raise ValueError(Diagnostic("record_readback", 'ASC readback failed'))
                need(self.root, len(manifest) + 4096)
                if not receipt.exists():
                    tmp = stage.with_suffix('.verify.part')
                    f = create(tmp)
                    try:
                        with f:
                            put_bytes(f, manifest)
                            sync(f)
                        publish(tmp, receipt)
                    finally:
                        tmp.unlink(missing_ok=True)
                if receipt.read_bytes() != manifest:
                    raise ValueError(Diagnostic("record_receipt", 'recording receipt mismatch'))
                publish(stage, final)
                self._published = manifest
            finally:
                stage.unlink(missing_ok=True)
        else:
            # A prior link succeeded, but cleanup or directory sync failed.
            if (receipt.read_bytes() != self._published or
                    file_digest(final) != json.loads(self._published)['sha256']):
                raise ValueError(Diagnostic("record_changed", 'published ASC or receipt changed'))
        if os.name != 'nt':
            os.fsync(int(self.root.name))
        return final

    def _write_asc(self, f, baseline):
        total = sum(self.accepted)
        need(self.root, 64 * total + len(HEADER))
        ordered = heapq.merge(*(chunks(*run) for run in self.runs))
        digest = hashlib.sha256()
        written = [0] * len(self.accepted)
        previous = None
        put_bytes(f, HEADER)
        digest.update(HEADER)
        for start in range(0, total, PAGE):
            rows = list(itertools.islice(ordered, PAGE))
            if len(rows) != min(PAGE, total-start):
                raise ValueError(Diagnostic("record_sort", 'incomplete sort run'))
            for r in rows:
                if previous is not None and r[:2] <= previous:
                    raise ValueError(Diagnostic("record_order", 'unordered sort run'))
                previous = r[:2]
                written[r[3]-1] += 1
            data = b''.join(map(asc_line, rows))
            need(self.root, len(data))
            put_bytes(f, data)
            digest.update(data)
        if next(ordered, None) is not None or written != self.accepted:
            raise ValueError(Diagnostic("record_count", 'count mismatch'))
        sync(f)
        receipt = dict(frames=total, rx=written, sha256=digest.hexdigest(),
                       start_rx=baseline, end_rx=[a+b for a,b in zip(baseline,written)])
        if self.intervals:
            receipt.update(intervals=self.intervals, end_rx=self.intervals[-1]['end_rx'])
        return json.dumps(receipt).encode('ascii')

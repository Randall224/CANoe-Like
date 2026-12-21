"""Manual dual Demo soak. No sockets, hardware, payload logs or scheduled jobs."""
import argparse
import asyncio
import json
import math
from pathlib import Path
import sys
import threading
import time


def emit(event, **fields):
    print(json.dumps(dict(event=event, **fields), ensure_ascii=True), flush=True)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def memory_mib():
    """Current RSS and process high-water mark, or null on unsupported systems."""
    try:
        if sys.platform == "win32":
            import ctypes as ct
            from ctypes import wintypes as w

            # PROCESS_MEMORY_COUNTERS: two DWORDs then eight SIZE_T fields.
            class Counters(ct.Structure):
                _fields_ = [("cb", w.DWORD), ("faults", w.DWORD),
                            ("peak", ct.c_size_t), ("rss", ct.c_size_t),
                            ("rest", ct.c_size_t * 6)]

            data = Counters()
            handle = ct.windll.kernel32.GetCurrentProcess
            handle.restype = w.HANDLE
            info = ct.windll.psapi.GetProcessMemoryInfo
            info.argtypes = [w.HANDLE, ct.POINTER(Counters), w.DWORD]
            data.cb = ct.sizeof(data)
            if info(handle(), ct.byref(data), data.cb):
                return [round(n / 1048576, 2) for n in (data.rss, data.peak)]
        elif sys.platform.startswith("linux"):
            rows = Path('/proc/self/status').read_text().splitlines()
            values = {r.split(':')[0]: int(r.split()[1]) for r in rows
                      if r.startswith(('VmRSS:', 'VmHWM:'))}
            return [round(values[k] / 1024, 2) for k in ('VmRSS', 'VmHWM')]
    except (OSError, AttributeError, KeyError, ValueError):
        pass
    return [None, None]


KEYS = ('demo|demo1', 'demo|demo2')


class Monitor:
    def __init__(self):
        self.source_rx = [0, 0]
        self.channel_peak = [0, 0]
        self.rx = [0, 0]
        self.tx = [0, 0]
        self.last_rx = [-1, -1]
        self.last_tx = [-1, -1]
        self.tx_gap = [0, 0]
        self.previous = -1
        self.merged_backwards = self.channel_backwards = 0
        self.latency = [0] * 1002  # 1 ms buckets, last bucket > 1 s
        self.max_ms = self.peak = self.samples = 0

    async def send(self, raw):
        event = json.loads(raw)
        if event['type'] == 'stats':
            self.samples += 1
            for key in ('total', 'tx_confirmed', 'queue', 'dropped', 'tx_dropped'):
                check(event[key] == sum(c[key] for c in event['channels']), key + ' mismatch')
            # Bridge resets the high-water marks after each stats interval.
            for c in event['channels']:
                i = KEYS.index(c['key'])
                self.channel_peak[i] = max(self.channel_peak[i], c['queue_peak'])
            self.peak = max(self.peak, event['queue_peak'])
            check(not any(event[k] for k in ('errors', 'recv_errors', 'dropped', 'tx_dropped')),
                  'bridge reported errors or discarded records')
            return
        check(event['type'] == 'frames', 'unexpected bridge event ' + event['type'])
        now = time.monotonic() - self.session.t0
        for f in event['items']:
            i, t = f['ch'], f['t']
            check(i in (0, 1) and f['channel_key'] == KEYS[i], 'misrouted frame')
            if f['dir'] == 'Rx':
                check(f['id'] == 0x123 and f['data'][6] == i, 'wrong Demo RX')
                self.rx[i] += 1
                self.channel_backwards += t < self.last_rx[i]
                self.merged_backwards += t < self.previous
                self.previous = self.last_rx[i] = t
                ms = max(0, (now - t) * 1000)
                self.max_ms = max(self.max_ms, ms)
                self.latency[min(1001, math.ceil(ms))] += 1
            else:
                check(f['dir'] == 'Tx' and f.get('src') == 'tx' and f['id'] == 0x234
                      and f['data'] == [160 + i], 'wrong Demo TX')
                self.tx[i] += 1
                if self.last_tx[i] >= 0:
                    self.tx_gap[i] = max(self.tx_gap[i], round((t - self.last_tx[i]) * 1000, 3))
                self.last_tx[i] = t

    def report(self):
        s = self.session
        remaining = math.ceil(sum(self.rx) * .99)
        p99 = None
        for i, n in enumerate(self.latency):
            if 0 < remaining <= n:
                p99 = i if i <= 1000 else '>1000'
                break
            remaining -= n
        with s._handoff_lock:
            fields = {k: [getattr(c, k) for c in s.channels]
                      for k in ('total', 'tx_confirmed', 'dropped', 'tx_dropped', 'pending')}
            self.peak = max(self.peak, s.queue_peak)
            for c in s.channels:
                i = c.index
                self.channel_peak[i] = max(self.channel_peak[i], c.queue_peak)
            source = self.source_rx.copy()
            elapsed = time.monotonic() - s.t0
        return dict(elapsed_s=round(elapsed, 3), rx=self.rx, tx=self.tx,
                    source_rx=source, channel_peak_queue=self.channel_peak.copy(),
                    source_fps=[round(n / elapsed, 2) for n in source],
                    rx_fps=[round(n / elapsed, 2) for n in self.rx],
                    **fields, rx_backwards=self.channel_backwards,
                    merged_rx_backwards=self.merged_backwards, peak_queue=self.peak,
                    rx_p99_ms_ceil=p99, rx_max_ms=round(self.max_ms, 3), tx_max_gap_ms=self.tx_gap,
                    stats_samples=self.samples, rss_peak_mib=memory_mib(), threads=threading.active_count())


async def run_round(bridge, args, number):
    m = Monitor()

    class DemoSession(bridge.Session):
        # One producer thread per channel. Count before conversion and _push,
        # independently of bridge counters. Compare only after joining readers.
        def _emit(self, can_id, ext, dlc, data, ch=0, is_rx=True, **kwargs):
            if is_rx:
                m.source_rx[ch] += 1
            return super()._emit(can_id, ext, dlc, data, ch, is_rx, **kwargs)

    s = m.session = DemoSession(m, asyncio.get_running_loop())
    rows = [dict(key=i + 1, period_ms=50 * (i + 1),
                 frame=dict(id=0x234, ext=False, data=[160 + i], channel_key=k))
            for i, k in enumerate(KEYS)]
    sent = [0, 0]

    def stop_cycles():
        rows_sent = s.cycle.stats()
        check(len(rows_sent) == 2 and all(item['sent'] for item in rows_sent),
              'one or both schedules did not transmit')
        for item in rows_sent:
            sent[item['key'] - 1] += item['sent']
        s.cycle.command('tx_cycle_stop', {})

    def verify_tasks():
        for task in tasks:
            if task.done():
                task.result()
                raise RuntimeError('bridge task exited early')

    tasks = []
    try:
        await s.start({'channels': [dict(key=k, interface='demo', channel=f'demo{i+1}',
                                         bitrate=250000, demo_rate=args.rate)
                                     for i, k in enumerate(KEYS)]})
        readers = [c.thread for c in s.channels]
        tasks = [asyncio.create_task(s.pump()), asyncio.create_task(s.cycle.run())]
        await asyncio.sleep(.15)
        check(not s.cycle.stats() and not any(c.tx_confirmed for c in s.channels), 'automatic TX')
        s.cycle.command('tx_cycle_replace', {'rows': rows})
        start = time.monotonic()
        emit('start', round=number, **m.report())
        last = start
        previous = m.rx + m.tx
        stall, restart = args.stall_ms, args.restart
        while True:
            await asyncio.sleep(min(.2, max(0, start + args.seconds - time.monotonic())))
            verify_tasks()
            now = time.monotonic()
            if stall and now - start >= args.seconds / 4:
                # Only the in-process consumer and scheduler pause. Readers continue.
                time.sleep(stall / 1000)
                emit('resume', round=number, **m.report())
                stall = 0
                continue
            if restart and now - start >= args.seconds / 2:
                stop_cycles()
                await asyncio.sleep(.15)
                check([c.tx_confirmed for c in s.channels] == sent, 'TX after stop')
                emit('stopped', round=number, cycle_sent=sent, **m.report())
                m.last_tx = [-1, -1]
                s.cycle.command('tx_cycle_replace', {'rows': rows})
                restart = False
                continue
            if now - last >= args.sample:
                emit('sample', round=number, **m.report())
                counts = m.rx + m.tx
                check(all(a > b for a, b in zip(counts, previous)), 'RX/TX stalled')
                previous, last = counts, now
            if now - start >= args.seconds:
                break
        stop_cycles()
        await s.stop()
        for _ in range(300):
            if s.queue.empty():
                break
            await asyncio.sleep(.01)
        verify_tasks()
        report = m.report()
        emit('end', round=number, cycle_sent=sent, **report)
        check(not any(t.is_alive() for t in readers), 'reader still running')
        check(not any(report['pending']) and s.queue.empty(), 'queue did not drain')
        check(report['source_rx'] == report['total'], 'Demo source/bridge RX count mismatch')
        check(m.rx == report['total'] and min(m.rx) > 0, 'RX count mismatch')
        check(m.tx == report['tx_confirmed'] == sent and min(sent) > 0, 'TX count mismatch')
        check(m.samples > 0, 'missing statistics')
        check(not m.channel_backwards, 'RX time reversed within a channel')
        check(all(0 < p <= m.peak for p in m.channel_peak), 'invalid channel queue peak')
        check(m.peak <= bridge.MAX_QUEUE, 'queue exceeded capacity')
        check(not any(report['dropped'] + report['tx_dropped']), 'record loss')
    except Exception:
        emit('diagnostic', round=number, **m.report())
        raise
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if s.state != 'closed':
            await s.stop()


async def main(args):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridge'))
    sys.modules['can'] = None  # do not even import a driver
    import can_bridge as bridge
    emit('config', platform=sys.platform, python=sys.version.split()[0], **vars(args))
    for number in range(1, args.rounds + 1):
        await run_round(bridge, args, number)
    emit('pass', rounds=args.rounds)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds', type=int, default=5, help='seconds per round (>= 3)')
    parser.add_argument('--rounds', type=int, default=1)
    parser.add_argument('--rate', type=int, default=200, help='target RX per second per channel')
    parser.add_argument('--sample', type=int, default=10, help='sample interval in seconds')
    parser.add_argument('--restart', action='store_true', help='stop and restart TX at midpoint')
    parser.add_argument('--stall-ms', type=int, default=0, help='one event-loop pause per round')
    options = parser.parse_args()
    if not (options.seconds >= 3 and options.rounds >= 1 and 20 <= options.rate <= 10000
            and options.sample >= 1 and 0 <= options.stall_ms <= 500):
        parser.error('seconds >= 3, rounds/sample >= 1, rate 20..10000, stall-ms 0..500')
    try:
        asyncio.run(main(options))
    except KeyboardInterrupt:
        emit('interrupted')
        sys.exit(130)
    except Exception as exc:
        emit('fail', reason=f'{type(exc).__name__}: {exc}')
        sys.exit(1)

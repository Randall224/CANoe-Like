"""Multi-channel bridge regressions: routing, attribution, per-bus stats."""
import asyncio
import json
import sys
import types
import unittest
from pathlib import Path

try:
    import websockets.sync.client
except ImportError:
    ws_pkg = types.ModuleType("websockets")
    ws_asyncio = types.ModuleType("websockets.asyncio")
    ws_server = types.ModuleType("websockets.asyncio.server")
    ws_server.serve = None
    ws_pkg.asyncio = ws_asyncio
    ws_asyncio.server = ws_server
    sys.modules.setdefault("websockets", ws_pkg)
    sys.modules.setdefault("websockets.asyncio", ws_asyncio)
    sys.modules.setdefault("websockets.asyncio.server", ws_server)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
import can_bridge  # noqa: E402
from periodic_tx import checked_frame  # noqa: E402


class FakeWs:
    def __init__(self):
        self.sent = []

    async def send(self, text):
        self.sent.append(json.loads(text))


class StopHistoryTests(unittest.IsolatedAsyncioTestCase):
    class Client(FakeWs):
        async def __aiter__(self):
            yield json.dumps({"cmd": "start", "channels": [
                {"interface": "demo", "channel": "demo1"},
                {"interface": "demo", "channel": "demo2"}]})
            self.session = can_bridge._OWNER
            # Queue more than one pump batch in the same event-loop turn.
            for i in range(350):
                for ch in self.session.channels:
                    self.session._emit(0x414, False, 2, list(i.to_bytes(2, "little")),
                                       ch.index, channel=ch)
            for ch in self.session.channels:
                yield json.dumps({"cmd": "tx", "channel_key": ch.key, "id": 0x411,
                                  "data": [ch.index], "ext": False})
            yield json.dumps({"cmd": "stop"})

    async def test_close_follows_ordered_history_and_final_counts(self):
        ws = self.Client()
        await can_bridge.handler(ws)
        last = ws.sent[-1]
        self.assertEqual(last["state"], "closed")
        frames = [f for m in ws.sent if m["type"] == "frames" for f in m["items"]]
        for ch in ws.session.channels:
            items = [f for f in frames if f["channel_key"] == ch.key]
            self.assertEqual([int.from_bytes(f["data"], "little") for f in items
                              if f["id"] == 0x414], list(range(350)))
            self.assertEqual([f["data"] for f in items if f["dir"] == "Tx"], [[ch.index]])
            final = last["channels"][ch.index]
            self.assertEqual(final["key"], ch.key)
            self.assertEqual(final["total"], len(items) - 1)
            self.assertEqual(final["tx_confirmed"], 1)
        self.assertTrue(ws.sent[1]["drain_on_stop"])
        self.assertTrue(last["history_drained"])
        self.assertIsNone(can_bridge._OWNER)

    async def test_blocked_pump_stops_both_readers_before_bounded_wait(self):
        class Blocked(self.Client):
            async def send(self, text):
                if json.loads(text)["type"] == "frames":
                    self.stopped = all(ch.stop_flag.is_set() for ch in self.session.channels)
                    await asyncio.Event().wait()
                await super().send(text)

        ws = Blocked()
        await asyncio.wait_for(can_bridge.handler(ws), 2)
        self.assertEqual(ws.sent[-1]["state"], "closed")
        self.assertFalse(ws.sent[-1]["history_drained"])
        self.assertTrue(ws.stopped)
        self.assertIsNone(can_bridge._OWNER)


class NormalizeTests(unittest.TestCase):
    def test_legacy_single_bus_becomes_one_channel(self):
        chans = can_bridge.normalize_channels(
            {"interface": "pcan", "channel": "PCAN_USBBUS2", "bitrate": 500000})
        self.assertEqual(len(chans), 1)
        self.assertEqual(chans[0]["key"], "pcan|PCAN_USBBUS2")
        self.assertEqual(chans[0]["bitrate"], 500000)

    def test_multi_channel_keys_and_bitrates(self):
        chans = can_bridge.normalize_channels({"channels": [
            {"interface": "pcan", "channel": "PCAN_USBBUS1", "bitrate": 500000},
            {"interface": "pcan", "channel": "PCAN_USBBUS2", "bitrate": 250000},
            {"interface": "demo"},
        ]})
        self.assertEqual([c["key"] for c in chans],
                         ["pcan|PCAN_USBBUS1", "pcan|PCAN_USBBUS2", "demo|demo3"])
        self.assertEqual([c["bitrate"] for c in chans], [500000, 250000, 250000])

    def test_duplicate_channel_rejected(self):
        with self.assertRaises(ValueError):
            can_bridge.normalize_channels({"channels": [
                {"interface": "pcan", "channel": "PCAN_USBBUS1"},
                {"interface": "pcan", "channel": "PCAN_USBBUS1"},
            ]})

    def test_checked_frame_preserves_channel_routing(self):
        frame = checked_frame({"id": 0x123, "ext": False, "data": [1],
                               "channel_key": "pcan|PCAN_USBBUS2", "channel": 1})
        self.assertEqual(frame["channel_key"], "pcan|PCAN_USBBUS2")
        self.assertEqual(frame["channel"], 1)
        with self.assertRaises(ValueError):
            checked_frame({"id": 0x123, "ext": False, "data": [1], "channel_key": 3})


class DemoMultiChannelTests(unittest.IsolatedAsyncioTestCase):
    async def test_two_demo_buses_route_and_attribute_frames(self):
        ws = FakeWs()
        sess = can_bridge.Session(ws, asyncio.get_running_loop())
        await sess.start({"channels": [
            {"key": "demo|demo1", "interface": "demo", "channel": "demo1",
             "bitrate": 250000, "demo_rate": 50},
            {"key": "demo|demo2", "interface": "demo", "channel": "demo2",
             "bitrate": 500000, "demo_rate": 50},
        ]})
        pump = asyncio.create_task(sess.pump())
        try:
            self.assertEqual([c["key"] for c in sess.public_channels()],
                             ["demo|demo1", "demo|demo2"])
            await sess.tx({"id": 0x234, "ext": False, "data": [0xAA],
                           "channel_key": "demo|demo2"})
            await sess.tx({"id": 0x235, "ext": False, "data": [0xBB]})
            with self.assertRaises(ValueError):
                await sess.tx({"id": 0x236, "ext": False, "data": [0xCC],
                               "channel_key": "pcan|PCAN_USBBUS9"})
            await asyncio.sleep(0.75)
        finally:
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
            await sess.stop()
        frames = [f for m in ws.sent if m["type"] == "frames" for f in m["items"]]
        tx2 = [f for f in frames if f["id"] == 0x234]
        tx1 = [f for f in frames if f["id"] == 0x235]
        self.assertEqual(tx2[0]["channel_key"], "demo|demo2")
        self.assertEqual(tx2[0]["ch"], 1)
        self.assertEqual(tx1[0]["channel_key"], "demo|demo1")
        rx_keys = {f["channel_key"] for f in frames if f["dir"] == "Rx"}
        self.assertEqual(rx_keys, {"demo|demo1", "demo|demo2"})
        stats = [m for m in ws.sent if m["type"] == "stats"]
        self.assertTrue(stats)
        chans = stats[-1]["channels"]
        self.assertEqual([c["key"] for c in chans], ["demo|demo1", "demo|demo2"])
        self.assertTrue(all(c["total"] > 0 for c in chans))
        self.assertTrue(all(c["load_pct"] is not None for c in chans))
        self.assertEqual(stats[-1]["total"], sum(c["total"] for c in chans))


class PressureTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ws = FakeWs()
        self.s = can_bridge.Session(self.ws, asyncio.get_running_loop())
        self.s.channels = [can_bridge.ChannelState(c) for c in
                           can_bridge.normalize_channels({"channels": [{}, {}]})]
        self.s.queue = can_bridge.FrameQueue(maxsize=2)

    async def test_stalled_producer_and_full_queue_share_capacity_in_arrival_order(self):
        s = self.s
        for bus in [0, 1]:
            other = 1 - bus
            # A blocked loop, then a blocked WebSocket. Both can fill up.
            for i in range(5):
                s._emit(1, False, 1, [i], bus)
            s._emit(1, False, 1, [9], other)
            await asyncio.sleep(0)
            self.assertEqual([ch.pending for ch in s.channels], [1, 1])
            self.assertEqual(s.queue.qsize(), 2)
            before = s.channels[other].dropped
            s._emit(1, False, 1, [10], other)
            await asyncio.sleep(0)
            self.assertEqual(s.channels[other].dropped, before + 1)
            task = asyncio.create_task(s.pump())
            try:
                await asyncio.sleep(.02)
                self.assertEqual([(f["ch"], f["data"]) for f in self.ws.sent[-1]["items"]],
                                 [(bus, [0]), (other, [9])])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_late_receiver_can_reclaim_space_after_loop_has_run(self):
        s = self.s
        s._emit(1, False, 1, [0], 0)
        s._emit(2, False, 1, [1], 0, False, count=False, src="tx")
        await asyncio.sleep(0)
        s._emit(3, False, 1, [2], 1)
        await asyncio.sleep(0)
        a, b = s.channels
        self.assertEqual((a.pending, b.pending), (1, 1))
        self.assertEqual((a.dropped, a.tx_dropped, b.dropped), (0, 1, 0))

    async def test_restart_discards_old_backlog_and_notices_even_for_same_key(self):
        s = self.s
        old = s.channels[0]
        s._emit(1, False, 1, [0], channel=old)
        s._enqueue(dict(type="status", state="error"))
        await asyncio.sleep(0)
        await s.start(dict(channels=[{}, {}]))
        try:
            s._emit(2, False, 1, [0], channel=old)
            await asyncio.sleep(0)
            self.assertFalse(s._notices)
            self.assertEqual(s.queue.qsize(), sum(ch.pending for ch in s.channels))
            task = asyncio.create_task(s.pump())
            try:
                await asyncio.sleep(.03)
                frames = [f for evt in self.ws.sent if evt["type"] == "frames" for f in evt["items"]]
                self.assertTrue(frames)
                self.assertEqual({f["id"] for f in frames}, {0x123})
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        finally:
            await s.stop()

    async def test_all_readers_can_borrow_then_share_capacity_with_stable_fifo(self):
        s = self.s
        s.channels = [can_bridge.ChannelState(c) for c in
                      can_bridge.normalize_channels({"channels": [{}] * 8})]
        s.queue = can_bridge.FrameQueue(80)
        for i in range(100):
            s._emit(1, False, 1, [i], 0)
        self.assertEqual(s.channels[0].pending, 80)
        for bus in reversed(range(1, 8)):
            for i in range(100):
                s._emit(1, False, 1, [i], bus)
        self.assertEqual([ch.rx_pending for ch in s.channels], [10] * 8)
        self.assertEqual(s.dropped, 720)
        self.assertEqual(s.queue_peak, 80)
        task = asyncio.create_task(s.pump())
        try:
            await asyncio.sleep(.03)
            got = [(f["ch"], f["data"][0]) for e in self.ws.sent for f in e.get("items", [])]
            self.assertEqual(got, [(bus, i) for bus in [0,7,6,5,4,3,2,1] for i in range(10)])
            self.assertTrue(all(c.pending == c.rx_pending == 0 for c in s.channels))
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_status_precedes_full_queue_and_only_rx_counts_as_rx_loss(self):
        s = self.s
        a, b = s.channels
        for ch in (a, b):
            s._enqueue(dict(type="frame", channel_key=ch.key, dir="Rx"))
        for kind in [dict(dir="Rx"), dict(dir="Tx", src="tx"), dict(dir="Tx")]:
            s._enqueue(dict(type="frame", channel_key=b.key, **kind))
        s._enqueue(dict(type="status", state="channel_error", channel_key=b.key))
        s._enqueue(dict(type="status", state="error"))
        task = asyncio.create_task(s.pump())
        try:
            await asyncio.sleep(.05)
            self.assertEqual([e.get("state") for e in self.ws.sent[:2]], ["channel_error", "error"])
            self.assertEqual((a.dropped, b.dropped, b.tx_dropped, b.echo_dropped), (0, 1, 1, 1))
            self.assertEqual((s.queue.qsize(), a.pending, b.pending), (0, 0, 0))
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_idle_notice_wakes_pump_without_becoming_a_frame(self):
        task = asyncio.create_task(self.s.pump())
        try:
            await asyncio.sleep(.01)
            self.s._push(dict(type="status", state="error"))
            await asyncio.sleep(.05)
            self.assertEqual(self.ws.sent, [dict(type="status", state="error")])
            self.assertEqual(self.s.queue_peak, 0)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_bounded_thread_handoff_preserves_drop_attribution(self):
        s = self.s
        for i in range(12):
            s._push(dict(type="frame", channel_key=s.channels[i % 2].key, dir="Rx"))
        self.assertEqual(s.queue.qsize(), 2)
        await asyncio.sleep(0)
        self.assertEqual([ch.dropped for ch in s.channels], [5, 5])
        self.assertEqual([ch.rx_pending for ch in s.channels], [1, 1])


class FaultTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_first_channel_allows_edit_on_second(self):
        class Commands(FakeWs):
            async def __aiter__(self):
                yield json.dumps(dict(cmd="start", channels=[{}, {}]))
                first = can_bridge._OWNER.channels[0]
                first.stop_flag.set()
                first.state = "error"
                yield json.dumps(dict(cmd="tx_cycle_upsert", row=dict(
                    key=12, period_ms=50, frame=dict(id=1, data=[], ext=False, channel=1))))
                await asyncio.sleep(.13)
                yield json.dumps(dict(cmd="tx_cycle_stop"))
        ws = Commands()
        await can_bridge.handler(ws)
        update, stop = [e for e in ws.sent if e["type"] == "tx_cycle"]
        self.assertTrue(update["ok"])
        self.assertGreaterEqual(stop["final"][0]["sent"], 1)

    async def test_channel_failure_removes_only_its_rows(self):
        s = can_bridge.Session(FakeWs(), asyncio.get_running_loop())
        await s.start(dict(channels=[{}, {}]))
        try:
            s.cycle.command("tx_cycle_replace", dict(rows=[
                dict(key=i+1, period_ms=100, frame=dict(id=1, ext=False, data=[], channel=i))
                for i in range(2)]))
            for i, ch in enumerate(s.channels):
                ch.stop_flag.set()
                ch.state = "error"
                s._channel_failed(ch)
                self.assertEqual([r["key"] for r in s.cycle.stats()], [] if i else [2])
                self.assertEqual(s.state, "error" if i else "open")
        finally:
            await s.stop()


if __name__ == "__main__":
    unittest.main()

class WorkerFailureTests(unittest.IsolatedAsyncioTestCase):
    async def test_pump_failure_stops_readers_notifies_and_releases_owner(self):
        from unittest.mock import patch
        class Client(FakeWs):
            async def __aiter__(self):
                yield json.dumps({"cmd":"start","interface":"demo"})
                self.session = can_bridge._OWNER
                await self.closed.wait()

            async def close(self, **kwargs):
                self.closed.set()

        ws = Client()
        ws.closed = asyncio.Event()
        with patch.object(can_bridge.FrameQueue, 'take_batch', side_effect=RuntimeError('pump fault')):
            await asyncio.wait_for(can_bridge.handler(ws), 1.5)
        self.assertEqual(ws.sent[-1]['state'],'error')
        self.assertIn('pump fault',ws.sent[-1]['message'])
        self.assertTrue(all(ch.stop_flag.is_set() and ch.thread is None for ch in ws.session.channels))
        self.assertTrue(ws.session.record_closed.is_set())
        self.assertIsNone(can_bridge._OWNER)

    async def test_broken_transport_still_closes_when_error_send_fails(self):
        class Broken(FakeWs):
            async def __aiter__(self):
                yield json.dumps({"cmd":"start","interface":"demo"})
                self.session = can_bridge._OWNER
                await self.closed.wait()

            async def send(self, text):
                message = json.loads(text)
                if message["type"] == "frames" or message.get("state") == "error":
                    raise OSError("transport failed")
                await super().send(text)

            async def close(self, **kwargs):
                self.code = kwargs["code"]
                self.closed.set()

        ws = Broken()
        ws.closed = asyncio.Event()
        await asyncio.wait_for(can_bridge.handler(ws), 1.5)
        self.assertEqual(ws.code,1011)
        self.assertIsNone(can_bridge._OWNER)
        self.assertTrue(ws.session.stop_flag.is_set())

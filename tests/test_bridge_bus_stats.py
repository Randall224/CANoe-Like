"""Bus-load / drop observability regressions (no hardware, no websockets)."""
import asyncio
import json
import sys
import types
import unittest
from pathlib import Path

# can_bridge imports websockets at module load; stub it so these unit
# tests run anywhere (the integration tests skip without the real lib).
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


class FrameBitsTests(unittest.TestCase):
    def test_classic_frame_bit_estimates(self):
        self.assertEqual(can_bridge.frame_bits(False, 8), 130)   # std 8B
        self.assertEqual(can_bridge.frame_bits(True, 8), 154)    # ext 8B
        self.assertEqual(can_bridge.frame_bits(False, 0), 53)
        self.assertEqual(can_bridge.frame_bits(True, 0), 77)
        self.assertEqual(can_bridge.frame_bits(False, 99), 130)  # dlc clamped


class FakeWs:
    def __init__(self):
        self.sent = []

    async def send(self, text):
        self.sent.append(json.loads(text))


class SessionStatsTests(unittest.IsolatedAsyncioTestCase):
    async def test_dlc_zero_remote_is_distinct_from_data(self):
        sess = can_bridge.Session(FakeWs(), asyncio.get_running_loop())
        for remote in (False, True):
            sess._emit(0x23, False, 0, [], remote=remote)
        data, request = sess.queue.take_batch()
        self.assertFalse(data.get("rtr"))
        self.assertTrue(request.get("rtr"))

    async def test_emit_counts_bits_rx_and_confirmed_tx_not_echo(self):
        sess = can_bridge.Session(FakeWs(), asyncio.get_running_loop())
        sess._emit(0x123, False, 8, [0] * 8, 0, True)                    # Rx
        sess._emit(0x123, False, 8, [0] * 8, 0, False, count=False, src="tx")
        sess._emit(0x123, False, 8, [0] * 8, 0, False, count=False)      # driver echo
        self.assertEqual(sess.total, 1)
        self.assertEqual(sess.bits_window, 260)

    async def test_queue_peak_and_drop_counting(self):
        sess = can_bridge.Session(FakeWs(), asyncio.get_running_loop())
        sess.queue = can_bridge.FrameQueue(maxsize=2)
        for _ in range(4):
            sess._enqueue({"type": "frame"})
        self.assertEqual(sess.queue_peak, 2)
        self.assertEqual(sess.dropped, 2)

    async def test_pump_stats_carry_load_errors_and_queue(self):
        ws = FakeWs()
        sess = can_bridge.Session(ws, asyncio.get_running_loop())
        sess.cfg = {"interface": "pcan", "bitrate": 250000}
        sess.errors = 3
        sess._emit(0x123, False, 8, [0] * 8, 0, True)
        task = asyncio.create_task(sess.pump())
        try:
            await asyncio.sleep(0.65)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        stats = [m for m in ws.sent if m["type"] == "stats"]
        self.assertTrue(stats, ws.sent)
        s = stats[-1]
        self.assertEqual(s["errors"], 3)
        self.assertEqual(s["queue_max"], can_bridge.MAX_QUEUE)
        self.assertIn("queue_peak", s)
        self.assertIsNotNone(s["load_pct"])
        self.assertGreater(s["load_pct"], 0)

    async def test_socketcan_load_is_null_not_fabricated(self):
        ws = FakeWs()
        sess = can_bridge.Session(ws, asyncio.get_running_loop())
        sess.cfg = {"interface": "socketcan", "bitrate": 250000}
        task = asyncio.create_task(sess.pump())
        try:
            await asyncio.sleep(0.65)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        stats = [m for m in ws.sent if m["type"] == "stats"]
        self.assertTrue(stats, ws.sent)
        self.assertIsNone(stats[-1]["load_pct"])
        self.assertIsNone(stats[-1]["bitrate"])


if __name__ == "__main__":
    unittest.main()

class HealthTests(unittest.IsolatedAsyncioTestCase):
    async def test_tx_confirmations_survive_lost_display_records(self):
        s = can_bridge.Session(FakeWs(), asyncio.get_running_loop())
        s.queue = can_bridge.FrameQueue(1)
        s._emit(1, False, 1, [1])
        s._emit(1, False, 1, [1], is_rx=False, count=False, src="tx")
        s._emit(1, False, 1, [1], is_rx=False, count=False)
        channels, size, _ = s._sample_stats(1)
        c = channels[0]
        self.assertEqual((size, c['rx_queue'], c['total'], c['dropped']), (1,1,1,0))
        self.assertEqual((c['tx_confirmed'], c['tx_dropped'], c['echo_dropped']), (1,1,1))

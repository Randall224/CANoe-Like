"""Multi-channel bridge regressions: routing, attribution, per-bus stats."""
import asyncio
import json
import sys
import types
import unittest
from pathlib import Path

if "websockets" not in sys.modules:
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


if __name__ == "__main__":
    unittest.main()

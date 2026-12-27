"""No-hardware regressions for ownership of the managed demo session."""
import http.client
import json
import os
from unittest.mock import patch
from pathlib import Path
import socket
import subprocess
import sys
import time
import unittest

try:
    from websockets.sync.client import connect
except ImportError:
    connect = None

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class BridgeLogTests(unittest.TestCase):
    @unittest.skipIf(connect is None, "needs websockets")
    def test_demo_startup_with_cp1252_pipe_default(self):
        with patch.object(sys, "path", [str(ROOT / "bridge"), *sys.path]):
            import manager
        proc = manager.BridgeProc(free_port())
        self.addCleanup(proc.stop)
        with patch.dict(os.environ, PYTHONIOENCODING="cp1252", PYTHONUNBUFFERED="1"):
            ok, error, _ = proc.start("demo", "demo1", 250000)
        self.assertTrue(ok, error)
        for _ in range(100):
            if "Default interface: demo" in "\n".join(proc.tail):
                break
            time.sleep(0.01)
        self.assertIn("Default interface: demo", "\n".join(proc.tail))


@unittest.skipIf(connect is None, "install websockets>=12 for the managed demo integration")
class ManagedDemoTests(unittest.TestCase):
    def setUp(self):
        self.port = free_port()
        ws_port = free_port()
        while ws_port == self.port:
            ws_port = free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        manager = subprocess.Popen(
            [sys.executable, "-B", str(ROOT / "bridge/manager.py"), "--port", str(self.port), "--ws-port", str(ws_port), "--no-update"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self.shutdown_manager, manager)
        self.wait_for(lambda: self.poll_ping() is not None)

    @staticmethod
    def shutdown_manager(manager):
        if manager.poll() is None:
            manager.terminate()
            manager.wait(timeout=10)

    def request(self, path, body=None, origin=None):
        headers = {"Origin": origin or self.origin}
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=8)
        try:
            conn.request("POST" if body is not None else "GET", path,
                         json.dumps(body) if body is not None else None, headers)
            response = conn.getresponse()
            return response.status, json.loads(response.read()), response.getheaders()
        finally:
            conn.close()

    def poll_ping(self):
        try:
            return self.request("/api/ping")[1]
        except OSError:
            return None

    def wait_for(self, predicate):
        end = time.monotonic() + 10
        while time.monotonic() < end:
            if predicate():
                return
            time.sleep(0.05)
        self.fail("Timed out waiting for bridge state")

    def start(self):
        status, reply, _ = self.request("/api/bridge/start", {"interface": "demo"})
        self.assertEqual(status, 200, reply)
        return reply["bridge"]

    @staticmethod
    def read_type(ws, kind):
        end = time.monotonic() + 4
        while time.monotonic() < end:
            event = json.loads(ws.recv(timeout=4))
            if event["type"] == kind:
                return event
        raise AssertionError(f"No {kind} event")

    def test_only_owner_controls_running_demo_and_reconnect_does_not_resume(self):
        bridge = self.start()
        self.addCleanup(lambda: self.request("/api/bridge/stop", {"ticket": bridge["ticket"]}))
        with connect(bridge["url"], origin=self.origin) as ws:
            hello = self.read_type(ws, "hello")
            self.assertIn("session_owner_v1", hello["capabilities"])
            self.assertIn("tx_stats_v1", hello["capabilities"])
            self.assertIn("bus_stats_v1", hello["capabilities"])
            self.assertIn("multi_channel_v1", hello["capabilities"])
            ws.send(json.dumps({"cmd": "start", "interface": "demo", "ticket": bridge["ticket"]}))
            self.assertEqual(self.read_type(ws, "status")["state"], "open")
            self.assertNotIn("ticket", self.request("/api/bridge/status")[1]["bridge"])
            self.assertEqual(self.request("/api/bridge/start", {"interface": "demo"})[0], 409)
            self.assertEqual(self.request("/api/bridge/stop", {})[0], 403)
            ws.send(json.dumps({"cmd": "tx_cycle_replace", "rows": [
                {"key": 1, "period_ms": 50, "frame": {"id": 0x234, "ext": False, "data": [0xAB]}}
            ]}))
            started = self.read_type(ws, "tx_cycle")
            self.assertTrue(started["ok"])
            ws.send(json.dumps({"cmd": "tx", "id": 0x234, "ext": False,
                                "data": [0xCD], "key": 7}))
            ack = self.read_type(ws, "tx")
            self.assertTrue(ack["ok"])
            self.assertEqual(ack["key"], 7)
            stats = self.read_type(ws, "stats")
            self.assertEqual(stats["tx_cycle"][0]["key"], 1)
            self.assertEqual(started["generations"]["1"], stats["tx_cycle"][0]["generation"])
            self.assertGreaterEqual(stats["tx_cycle"][0]["sent"], 1)
            end = time.monotonic() + 4
            while time.monotonic() < end:
                batch = self.read_type(ws, "frames")["items"]
                if any(f["id"] == 0x234 and f["data"] == [0xAB] and f["dir"] == "Tx"
                       and f.get("src") == "tx" for f in batch):
                    break
            else:
                self.fail("Owner's periodic send stopped")
        self.wait_for(lambda: not self.poll_ping()["bridge"]["running"])
        bridge = self.start()
        with connect(bridge["url"], origin=self.origin) as ws:
            self.read_type(ws, "hello")
            ws.send(json.dumps({"cmd": "start", "ticket": bridge["ticket"]}))
            self.assertEqual(self.read_type(ws, "status")["state"], "open")
            for _ in range(10):
                self.assertTrue(all(f["dir"] == "Rx" for f in self.read_type(ws, "frames")["items"]))
        self.wait_for(lambda: not self.poll_ping()["bridge"]["running"])

    def test_default_and_custom_bit_rates_are_forwarded_without_rewriting(self):
        self.assertTrue(self.poll_ping()["custom_bitrate"])
        for body, expected in (({"interface": "demo"}, 250000),
                               ({"interface": "demo", "bitrate": 400000}, 400000)):
            status, reply, _ = self.request("/api/bridge/start", body)
            self.assertEqual(status, 200, reply)
            bridge = reply["bridge"]
            self.assertEqual(bridge["bitrate"], expected)
            try:
                with connect(bridge["url"], origin=self.origin) as ws:
                    self.assertIn("custom_bitrate_v1", self.read_type(ws, "hello")["capabilities"])
                    ws.send(json.dumps({"cmd": "start", "ticket": bridge["ticket"]}))
                    opened = self.read_type(ws, "status")
                    self.assertEqual(opened["state"], "open")
                    self.assertEqual(opened["bitrate"], expected)
            finally:
                self.request("/api/bridge/stop", {"ticket": bridge["ticket"]})
            self.wait_for(lambda: not self.poll_ping()["bridge"]["running"])

    def test_bitrate_endpoints_reject_bad_input_instead_of_defaulting(self):
        for value in (0, -1, True, 500000.5, 1000001, None, "", "250K"):
            with self.subTest(value=value):
                status, reply, _ = self.request("/api/bridge/start", {"interface": "demo", "bitrate": value})
                self.assertEqual(status, 400)
                self.assertIn("bit/s", reply["error"])
        for value in ("", "0", "250000.5", "250K"):
            self.assertEqual(self.request("/api/devices?bitrate="+value)[0], 400)
        self.assertFalse(self.poll_ping()["bridge"]["running"])

    def test_online_owner_cannot_enable_local_recording(self):
        origin = "https://canoe-like.pages.dev"
        status, reply, _ = self.request("/api/bridge/start", {"interface": "demo"}, origin)
        self.assertEqual(status, 200)
        bridge = reply["bridge"]
        with connect(bridge["url"], origin=origin) as ws:
            ws.send(json.dumps({"cmd": "start", "ticket": bridge["ticket"]}))
            opened = self.read_type(ws, "status")
            self.assertEqual(opened["state"], "open")
            self.assertFalse(opened["local_record"])
            ws.send(json.dumps({"cmd": "stop"}))

    def test_manager_denies_an_unrecognized_origin(self):
        status, _, headers = self.request("/api/bridge/start", {"interface": "demo"},
                                           origin="https://unrecognized.example")
        self.assertEqual(status, 403)
        self.assertNotIn("Access-Control-Allow-Origin", dict(headers))
        self.assertFalse(self.poll_ping()["bridge"]["running"])


    def test_manager_starts_two_demo_channels_and_routes_tx(self):
        self.assertTrue(self.poll_ping()["multi_channel"])
        status, reply, _ = self.request("/api/bridge/start", {"channels": [
            {"key": "demo|demo1", "interface": "demo", "channel": "demo1", "bitrate": 250000},
            {"key": "demo|demo2", "interface": "demo", "channel": "demo2", "bitrate": 500000},
        ]})
        self.assertEqual(status, 200, reply)
        bridge = reply["bridge"]
        self.assertEqual([c["key"] for c in bridge["channels"]], ["demo|demo1", "demo|demo2"])
        try:
            with connect(bridge["url"], origin=self.origin) as ws:
                self.read_type(ws, "hello")
                ws.send(json.dumps({"cmd": "start", "ticket": bridge["ticket"]}))
                opened = self.read_type(ws, "status")
                self.assertEqual(opened["state"], "open")
                self.assertEqual([c["key"] for c in opened["channels"]],
                                 ["demo|demo1", "demo|demo2"])
                ws.send(json.dumps({"cmd": "tx", "id": 0x234, "ext": False,
                                    "data": [0xAB], "key": 9,
                                    "channel_key": "demo|demo2"}))
                ack = self.read_type(ws, "tx")
                self.assertTrue(ack["ok"])
                self.assertEqual(ack["channel_key"], "demo|demo2")
                end = time.monotonic() + 4
                seen_rx, seen_tx = set(), False
                while time.monotonic() < end and not (len(seen_rx) == 2 and seen_tx):
                    for f in self.read_type(ws, "frames")["items"]:
                        if f["dir"] == "Rx":
                            seen_rx.add(f["channel_key"])
                        if f["id"] == 0x234 and f["dir"] == "Tx":
                            seen_tx = f["channel_key"] == "demo|demo2"
                self.assertEqual(seen_rx, {"demo|demo1", "demo|demo2"})
                self.assertTrue(seen_tx)
                stats = self.read_type(ws, "stats")
                self.assertEqual([c["key"] for c in stats["channels"]],
                                 ["demo|demo1", "demo|demo2"])
        finally:
            self.request("/api/bridge/stop", {"ticket": bridge["ticket"]})
        self.wait_for(lambda: not self.poll_ping()["bridge"]["running"])

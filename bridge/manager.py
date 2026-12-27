#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Serve the local workspace, detect adapters and manage a single bridge subprocess.
CANoe-Like.bat opens this manager and the browser together.

JSON endpoints:
  GET  /api/ping
  GET  /api/devices
  POST /api/bridge/start   {"interface":"pcan","channel":"PCAN_USBBUS1","bitrate":250000}
                            or {"channels":[{"key":"pcan|PCAN_USBBUS1","interface":"pcan",
                            "channel":"PCAN_USBBUS1","bitrate":250000}, ...]} (multiple channels)
  POST /api/bridge/stop    {"ticket":"<connect ticket returned by start>"}
  GET  /api/bridge/status
"""

import argparse
import atexit
import collections
import hmac
import ctypes
import ctypes.wintypes
import importlib.util
import json
import mimetypes
import os
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
BRIDGE_SCRIPT = HERE / "can_bridge.py"
VERSION = "1.9"  # Match BRIDGE_VERSION.
OFFICIAL_ORIGIN = "https://canoe-like.pages.dev"

# Use the same driver classifications as the bridge.
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from bitrate import DEFAULT_BITRATE, BitrateError, bus_bitrate_kwargs, parse_bitrate
from driver_errors import Diagnostic, bounded_detail, classify_open_error, detail_arg, is_virtual_device, reason_text, wire

# Allow local vendor libraries such as PCANBasic.dll.
_here_str = str(HERE)
if _here_str not in os.environ.get("PATH", "").split(os.pathsep):
    os.environ["PATH"] = _here_str + os.pathsep + os.environ.get("PATH", "")
if hasattr(os, "add_dll_directory"):
    try:
        os.add_dll_directory(_here_str)
    except OSError:
        pass

# Demo requires no hardware.
INTERFACES = [
    ("pcan", "PCAN"),
    ("kvaser", "Kvaser"),
    ("slcan", "USB-CAN / SLCAN (serial)"),
    ("vector", "Vector"),
    ("socketcan", "SocketCAN"),
]


def _port_open(host, port, timeout=0.15):
    """Check for a listener on the specified port."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _create_win_job():
    """Bind the child to a Windows Job Object so it exits with the manager."""
    if os.name != "nt":
        return None
    try:
        k32 = ctypes.windll.kernel32
        job = k32.CreateJobObjectW(None, None)
        if not job:
            return None

        class _IO_COUNTERS(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
            )]

        class _BASIC_LIMIT(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.wintypes.DWORD),
                ("SchedulingClass", ctypes.wintypes.DWORD),
            ]

        class _EXT_LIMIT(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BASIC_LIMIT),
                ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        info = _EXT_LIMIT()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            k32.CloseHandle(job)
            return None
        return job
    except Exception:
        return None


class BridgeProc:
    """Manage one can_bridge.py process."""

    def __init__(self, ws_port=8765, origins=()):
        self.ws_port = ws_port
        self.origins = tuple(origins)
        self.record_console = False
        self.record_parent = None
        self.ticket = None
        self.lock = threading.RLock()
        self.proc = None
        self.info = {}
        self.tail = collections.deque(maxlen=60)
        self._job = _create_win_job()

    @staticmethod
    def _pump(pipe, tail, console=False):
        try:
            for line in iter(pipe.readline, ""):
                tail.append(line.rstrip())
        except Exception:
            pass
        finally:
            if console:
                print("[ASC] SESSION ENDED. Treat any interval without VERIFIED as incomplete. Reconnecting does not resume recording.",
                      file=sys.stderr, flush=True)
            try:
                pipe.close()
            except Exception:
                pass

    def start(self, interface, channel, bitrate, channels=None, record_origin=None):
        with self.lock:
            if self.status()["running"]:
                return False, Diagnostic("bridge_busy", "The bridge is in use. Disconnect the original page and retry."), {}
            self.stop()
            if _port_open("127.0.0.1", self.ws_port):
                return False, Diagnostic("port_d_is_busy_close_any", "Port %d is busy. Close any remaining can_bridge process and retry.", self.ws_port), {}
            cmd = [
                sys.executable, str(BRIDGE_SCRIPT),
                "--interface", str(interface),
                "--bitrate", str(int(bitrate)),
                "--port", str(self.ws_port),
            ]
            if channel:
                cmd += ["--channel", str(channel)]
            if channels:
                cmd += ["--channels-json", json.dumps(channels)]
            ticket = secrets.token_urlsafe(32)
            env = dict(os.environ, CANOE_BRIDGE_TICKET=ticket, CANOE_BRIDGE_ORIGINS=json.dumps(self.origins))
            # The bridge log pipe carries Chinese text even on cp1252 hosts.
            env["PYTHONIOENCODING"] = "utf-8"
            # Only manager startup can grant terminal access; never forward API options.
            env.pop("CANOE_ASC_CONSOLE", None)
            env.pop("CANOE_ASC_PARENT", None)
            env.pop("CANOE_RECORD_ORIGIN", None)
            if record_origin and not self.record_console:
                env["CANOE_RECORD_ORIGIN"] = record_origin
                if self.record_parent:
                    env["CANOE_ASC_PARENT"] = self.record_parent
            if self.record_console:
                env["CANOE_ASC_CONSOLE"] = "1"
                if self.record_parent:
                    env["CANOE_ASC_PARENT"] = self.record_parent
            kwargs = {"env": env}
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            try:
                self.proc = subprocess.Popen(
                    cmd, cwd=str(ROOT), stdout=subprocess.PIPE,
                    stderr=None if self.record_console else subprocess.STDOUT, encoding="utf-8", bufsize=1, **kwargs
                )
            except Exception as exc:
                return False, Diagnostic("bridge_startup_failed_s", "Bridge startup failed: %s", detail_arg(exc)), {}

            if self._job and os.name == "nt":
                try:
                    ctypes.windll.kernel32.AssignProcessToJobObject(
                        self._job, ctypes.c_void_p(int(self.proc._handle))
                    )
                except Exception:
                    pass

            self.tail.clear()
            threading.Thread(
                target=self._pump, args=(self.proc.stdout, self.tail, self.record_console), daemon=True
            ).start()

            deadline = time.time() + 6
            while time.time() < deadline:
                rc = self.proc.poll()
                if rc is not None:
                    detail = " | ".join(list(self.tail)[-6:])
                    self.proc = None
                    return False, Diagnostic("bridge_exited_code_s_s", "Bridge exited (code %s)%s",
                        rc, ": " + bounded_detail(detail) if detail else ""
                    ), {}
                if _port_open("127.0.0.1", self.ws_port):
                    self.info = {
                        "interface": interface, "channel": channel or "",
                        "bitrate": int(bitrate), "pid": self.proc.pid,
                        "channels": channels or [{
                            "key": "%s|%s" % (interface, channel or ""),
                            "interface": interface, "channel": channel or "",
                            "bitrate": int(bitrate),
                        }],
                        "url": "ws://127.0.0.1:%d" % self.ws_port,
                    }
                    self.ticket = ticket
                    return True, "", dict(self.info, ticket=ticket)
                time.sleep(0.1)

            detail = " | ".join(list(self.tail)[-6:])
            self.stop()
            return False, Diagnostic("bridge_startup_timed_out_6_s", "Bridge startup timed out (6 s)%s",
                ": " + bounded_detail(detail) if detail else ""
            ), {}

    def stop_client(self, ticket):
        with self.lock:
            if not self.status()["running"]:
                return False
            if not self.ticket or not isinstance(ticket, str) or not hmac.compare_digest(ticket.encode(), self.ticket.encode()):
                return None
            return self.stop()

    def stop(self):
        with self.lock:
            self.ticket = None
            proc = self.proc
            if proc is None:
                return False
            try:
                if proc.poll() is None:
                    # Try CTRL_BREAK_EVENT before TerminateProcess
                    # so that the child can release driver handles cleanly.
                    sent_graceful = False
                    if os.name == "nt" and hasattr(signal, "CTRL_BREAK_EVENT"):
                        try:
                            proc.send_signal(signal.CTRL_BREAK_EVENT)
                            proc.wait(timeout=2)
                            sent_graceful = True
                        except Exception:
                            pass
                    if not sent_graceful and proc.poll() is None:
                        proc.terminate()
                        try:
                            proc.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait(timeout=2)
            except Exception:
                pass
            self.proc = None
            self.info = {}
            # Wait for the listener to close before another startup.
            for _ in range(20):
                if not _port_open("127.0.0.1", self.ws_port):
                    break
                time.sleep(0.1)
            return True

    def status(self):
        with self.lock:
            proc = self.proc
            if proc is None or proc.poll() is not None:
                return {"running": False}
            result = dict(self.info)
            result.update({"running": True, "pid": proc.pid})
            return result


def detect_devices(timeout=2.5, bitrate=DEFAULT_BITRATE, active_bridge=None):
    """Enumerate candidate devices and test opening individual channels."""
    active_running = bool(active_bridge and active_bridge.get("running"))
    active_iface = str(active_bridge.get("interface") or "") if active_running else ""
    active_ch = str(active_bridge.get("channel") or "") if active_running else ""
    active_channels = active_bridge.get("channels") if active_running else None
    active_pairs = {(str(c.get("interface") or ""), str(c.get("channel") or ""))
                    for c in active_channels if isinstance(c, dict)} if isinstance(active_channels, list) else set()
    if active_iface:
        active_pairs.add((active_iface, active_ch))

    try:
        import can
        has_can = True
    except Exception:
        can = None
        has_can = False

    found = {}
    if has_can:
        def probe(key, channel, rate_kwargs):
            for attempt in range(2):
                try:
                    bus = can.Bus(interface=key, channel=channel,
                                  receive_own_messages=False, **rate_kwargs)
                except Exception as exc:
                    if key == "pcan" and attempt == 0:
                        time.sleep(0.25)
                        continue
                    return False, str(exc)
                try:
                    bus.shutdown()
                except Exception:
                    pass
                return True, ""

        def one(key):
            try:
                configs = can.detect_available_configs(key, timeout=timeout) or []
            except Exception as exc:
                return key, [], detail_arg(exc), {}
            if not configs and key == "pcan":
                try:
                    from can.interfaces.pcan.basic import PCANBasic
                    PCANBasic()
                except Exception as exc:
                    return key, [], Diagnostic("cannot_load_pcanbasic_dll_install_peak", "Cannot load PCANBasic.dll. Install PEAK PCAN-Basic API and put the 64-bit DLL in C:\\Windows\\System32: %s", detail_arg(exc)), {}
            channels = []
            names = {}   # Map channel numbers to driver names for virtual device detection.
            for cfg in configs:
                if cfg.get("interface") and cfg.get("interface") != key:
                    continue
                ch = cfg.get("channel")
                if ch is not None and str(ch) not in channels:
                    channels.append(str(ch))
                if ch is not None:
                    names.setdefault(str(ch), str(cfg.get("device_name") or ""))
            return key, channels, None, names

        pool = ThreadPoolExecutor(max_workers=len(INTERFACES))
        futures = [pool.submit(one, key) for key, _ in INTERFACES]
        try:
            for future in as_completed(futures, timeout=timeout + 2):
                try:
                    key, channels, err, names = future.result()
                except Exception:
                    continue
                found[key] = (channels, err, names)
        except TimeoutError:
            pass  # Use partial results if one driver stalls.
        finally:
            # True timeout: do not wait for a hung driver thread.
            pool.shutdown(wait=False, cancel_futures=True)

    no_serial = importlib.util.find_spec("serial") is None
    devices = []
    for key, label in INTERFACES:
        candidates, err, names = found.get(key, ([], None, {}))
        connected_here = [ch for (iface, ch) in active_pairs if iface == key]
        is_self_connected = active_running and bool(connected_here)
        for ch in connected_here:
            if ch and ch not in candidates:
                candidates = [ch] + list(candidates)

        # Enumeration alone is insufficient. Virtual devices bundled with
        # drivers are not physical hardware or evidence of a working connection.
        virtual_names, real_candidates = [], []
        for ch in candidates:
            vname = names.get(str(ch), "")
            if is_virtual_device(vname) and not (key, str(ch)) in active_pairs:
                if vname and vname not in virtual_names:
                    virtual_names.append(vname)
                continue
            real_candidates.append(ch)

        channels, first_error, rate_error = [], None, ""
        rate_kwargs = None
        if real_candidates:
            try:
                rate_kwargs = bus_bitrate_kwargs(key, bitrate)
            except BitrateError as exc:
                rate_error = reason_text(exc)
            except (ImportError, OSError) as exc:
                first_error = detail_arg(exc)
        for ch in real_candidates:
            if (key, str(ch)) in active_pairs or (is_self_connected and not connected_here and len(real_candidates) == 1):
                channels.append(str(ch))
                continue
            if rate_kwargs is None:
                continue
            ok, detail = probe(key, ch, rate_kwargs)
            if ok:
                channels.append(str(ch))
            elif first_error is None:
                first_error = detail

        reason, dev_state = "", "none"
        if channels:
            dev_state = "ok"
        elif rate_error:
            dev_state = "bitrate"
            reason = rate_error
        elif err is not None:
            dev_state = "error"
            reason = Diagnostic("detection_failed", "Detection failed: %s", detail_arg(err))
        elif not has_can:
            dev_state = "error"
            reason = Diagnostic("python_can_is_not_installed", "python-can is not installed")
        elif virtual_names and not real_candidates:
            # Explain when only virtual channels were detected.
            dev_state = "virtual"
            reason = Diagnostic("only_virtual_channels_found_s_connect",
                                "Only virtual channels found (%s). Connect hardware and rescan or select Demo.",
                                bounded_detail(" / ".join(virtual_names)))
        elif real_candidates and first_error is not None:
            if isinstance(first_error, Diagnostic) or not str(first_error).strip():
                dev_state = "error"
                reason = Diagnostic("detection_failed", "Detection failed: %s",
                                    detail_arg(first_error))
            else:
                kind, text = classify_open_error(first_error)
                dev_state = {
                    "busy": "busy", "param": "param",
                    "notfound": "none", "hw": "error", "driver": "error",
                }.get(kind, "error")
                reason = Diagnostic("s_driver_detail_s", "%s. Driver detail: %s",
                                    text or Diagnostic("cannot_open_channel", "Cannot open channel"),
                                    bounded_detail(first_error))
        elif key == "slcan" and no_serial:
            reason = Diagnostic("no_serial_devices_found_install_pyserial", "No serial devices found. Install pyserial to scan USB-CAN.")
        else:
            reason = Diagnostic("no_device_detected_check_the_connection", "No device detected. Check the connection and driver.")
        devices.append({
            "id": key, "label": label, "available": bool(channels),
            "channels": channels, "state": dev_state,
            **(wire(reason, "reason") if reason else {"reason": "", "code": None, "args": []}),
            "connected": is_self_connected,
        })
    devices.append({
        "id": "demo", "label": "Demo (no hardware)",
        "available": True, "reason": "", "code": None, "args": [], "state": "ok",
        "connected": active_running and any(iface == "demo" for iface, _ in active_pairs),
        "channels": ["demo1", "demo2"],
    })
    return {"ok": True, "pythonCan": has_can, "devices": devices}


class ManagerHandler(BaseHTTPRequestHandler):
    server_version = "CANoeLikeManager/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if getattr(self.server, "verbose", False):
            super().log_message(fmt, *args)

    def _allowed_request(self, require_origin=False):
        if self.headers.get("Host") not in self.server.local_hosts:
            return False
        origins = self.headers.get_all("Origin", [])
        return (not origins and not require_origin) or (len(origins) == 1 and origins[0] in self.server.origins)

    def _cors(self):
        origin = self.headers.get("Origin")
        self.send_header("Vary", "Origin")
        if origin in self.server.origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send(self, code, obj, content_type="application/json; charset=utf-8"):
        if isinstance(obj, (dict, list)):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8", "replace")
        elif isinstance(obj, str):
            body = obj.encode("utf-8", "replace")
        else:
            body = obj
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("X-Frame-Options", "DENY")
        if self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_OPTIONS(self):
        if not self._allowed_request(require_origin=True):
            self._send(403, {"ok": False, **wire(Diagnostic("origin_denied", "Untrusted page origin"), "error")})
            return
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 <= length <= 16384:
                return None
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            return body if isinstance(body, dict) else None
        except (ValueError, OSError):
            return None

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if not self._allowed_request():
            self._send(403, {"ok": False, **wire(Diagnostic("origin_denied", "Untrusted page origin"), "error")})
            return
        mgr = self.server.mgr
        if path == "/api/ping":
            self._send(200, {"ok": True, "version": VERSION, "session_ticket": True, "custom_bitrate": True,
                             "multi_channel": True,
                             "bridge": mgr.status()})
        elif path == "/api/devices":
            query = parse_qs(parsed.query, keep_blank_values=True)
            try:
                bitrate = parse_bitrate(query.get("bitrate", [DEFAULT_BITRATE])[0])
            except BitrateError as exc:
                self._send(400, {"ok": False, **wire(exc, "error")})
                return
            with mgr.lock:
                active = mgr.status()
                # Probe and bridge start are mutually exclusive (same lock):
                # probing opens devices, starting must not race it.
                if not self.server.demo_only:
                    self._send(200, detect_devices(bitrate=bitrate, active_bridge=active))
                    return
            if self.server.demo_only:
                self._send(200, {"ok": True, "devices": [{"id": "demo", "label": "Demo",
                    "available": True, "state": "ok", "reason": "", "code": None, "args": [],
                    "channels": ["demo1", "demo2"]}]})
                return
            self._send(200, detect_devices(bitrate=bitrate, active_bridge=active))
        elif path == "/api/bridge/status":
            self._send(200, {"ok": True, "bridge": mgr.status()})
        else:
            self._static(path)

    def do_POST(self):
        path = urlparse(self.path).path
        if not self._allowed_request(require_origin=True):
            self.close_connection = True
            self._send(403, {"ok": False, **wire(Diagnostic("origin_denied", "Untrusted page origin"), "error")})
            return
        mgr = self.server.mgr
        data = self._body()
        if data is None:
            self.close_connection = True
            self._send(400, {"ok": False, **wire(Diagnostic("invalid_request", "Invalid request"), "error")})
            return
        if path == "/api/bridge/start":
            allowed = [key for key, _ in INTERFACES] + ["demo"]
            if self.server.demo_only:
                allowed = ["demo"]
            channels = data.get("channels")
            if channels is not None:
                if not isinstance(channels, list) or not 1 <= len(channels) <= 8:
                    self._send(400, {"ok": False, **wire(Diagnostic("select_1_to_8_channels", "Select 1 to 8 channels"), "error")})
                    return
                normalized, seen = [], set()
                try:
                    for entry in channels:
                        if not isinstance(entry, dict):
                            raise ValueError(Diagnostic("invalid_channel_configuration", "Invalid channel configuration"))
                        entry_iface = str(entry.get("interface") or "")
                        if entry_iface not in allowed:
                            self._send(400, {"ok": False, **wire(Diagnostic("unknown_interface", "Unknown interface: %s", entry_iface), "error")})
                            return
                        entry_channel = str(entry.get("channel") or "")
                        if entry_iface == "demo" and not entry_channel:
                            entry_channel = "demo%d" % (len(normalized) + 1)
                        key = str(entry.get("key") or "%s|%s" % (entry_iface, entry_channel))
                        if len(key) > 96 or key in seen or (entry_iface, entry_channel) in seen:
                            raise ValueError(Diagnostic("duplicate_or_invalid_channel", "Duplicate or invalid channel: %s", key))
                        seen.add(key)
                        seen.add((entry_iface, entry_channel))
                        normalized.append({
                            "key": key, "interface": entry_iface,
                            "channel": entry_channel,
                            "bitrate": parse_bitrate(entry.get("bitrate", data.get("bitrate", DEFAULT_BITRATE))),
                        })
                except ValueError as exc:
                    self._send(400, {"ok": False, **wire(exc, "error")})
                    return
                channels = normalized
                iface = channels[0]["interface"]
                bitrate = channels[0]["bitrate"]
                first_channel = channels[0]["channel"]
            else:
                iface = str(data.get("interface") or "")
                if iface not in allowed:
                    self._send(400, {"ok": False, **wire(Diagnostic("unknown_interface", "Unknown interface: %s", iface), "error")})
                    return
                try:
                    bitrate = parse_bitrate(data.get("bitrate", DEFAULT_BITRATE))
                except BitrateError as exc:
                    self._send(400, {"ok": False, **wire(exc, "error")})
                    return
                first_channel = str(data.get("channel") or "")
            if self.server.demo_only and not channels:
                channels = [{"interface": "demo", "channel": first_channel or "demo1", "bitrate": bitrate}]
            with mgr.lock:
                if mgr.status()["running"]:
                    self._send(409, {"ok": False, **wire(Diagnostic("bridge_busy", "The bridge is in use. Disconnect the original page and retry."), "error")})
                    return
                origin = self.headers.get("Origin")
                local = "http://" + self.headers["Host"]
                ok, err, info = mgr.start(iface, first_channel, bitrate, channels,
                                          origin if origin == local and self.server.server_address[0] == "127.0.0.1" else None)
            error = {"error": err, "code": None, "args": []} if ok else wire(err, "error")
            self._send(200 if ok else 500, {"ok": ok, "bridge": info, **error})
        elif path == "/api/bridge/stop":
            stopped = mgr.stop_client(data.get("ticket"))
            if stopped is None:
                self._send(403, {"ok": False, **wire(Diagnostic("owner_required", "Only the owning page can stop the bridge"), "error")})
            else:
                self._send(200, {"ok": True, "stopped": stopped})
        else:
            self._send(404, {"ok": False, **wire(Diagnostic("not_found", "not found"), "error")})

    def _static(self, path):
        rel = unquote(path).lstrip("/") or "index.html"
        if self.server.mgr.record_console and rel not in {
                "lang-en.js", "lang-zh-CN.js", "i18n.js",
                "index.html", "app.js", "style.css", "live.js", "parsers.js", "clp.js", "graphics.js"}:
            self._send(404, {"ok": False, **wire(Diagnostic("not_found", "not found"), "error")})
            return
        # Serve only the bundled frontend or the source tree equivalent.
        # Avoid cached assets from a previous build.
        static_root = ROOT / "app" if (ROOT / "app" / "index.html").is_file() else ROOT
        static_root = static_root.resolve()
        target = (static_root / rel).resolve()
        try:
            target.relative_to(static_root)
        except ValueError:
            self._send(403, {"ok": False, **wire(Diagnostic("forbidden", "forbidden"), "error")})
            return
        if not target.is_file():
            self._send(404, {"ok": False, **wire(Diagnostic("not_found", "not found"), "error")})
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        self._send(200, target.read_bytes(), ctype)



def _configure_stdio():
    """Use UTF-8 for Windows terminals and redirected output, including paths and driver errors."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def main():
    _configure_stdio()
    ap = argparse.ArgumentParser(description="CANoe Like local bridge manager")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8766, help="Page/API HTTP port")
    ap.add_argument("--ws-port", type=int, default=8765, help="Bridge WebSocket port")
    ap.add_argument("--open-browser", action="store_true", help="Open the browser on startup")
    ap.add_argument("--page-url", default="", help="Page URL for --open-browser (default: local page)")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--record-console", action="store_true", help="Local page only. Authorize session ASC recording in the terminal.")
    ap.add_argument("--demo-only", action="store_true", help="Demo only. Do not enumerate devices.")
    ap.add_argument("--no-update", action="store_true",
                    help="Use the verified local version without network updates")
    ap.add_argument("--private-parent", help="Private Linux recording directory")
    args = ap.parse_args()
    if args.record_console and (args.host != "127.0.0.1" or args.page_url or
                                not sys.stdin.isatty() or not sys.stderr.isatty()):
        ap.error("recording console requires a local interactive terminal and local page")
    if args.private_parent and (not (args.record_console or args.demo_only) or sys.platform != "linux"):
        ap.error("private parent only supported on Linux with recording console or Demo")

    # The BAT checks for updates before manager startup.
    # Do not fetch a second copy of the page here.
    try:
        httpd = ThreadingHTTPServer((args.host, args.port), ManagerHandler)
    except OSError as exc:
        print("[ERR] Cannot listen on {}:{}: {}".format(args.host, args.port, exc), file=sys.stderr)
        raise SystemExit(1)
    port = httpd.server_port
    local_hosts = {"127.0.0.1:%d" % port, "localhost:%d" % port}
    if port == 80:
        local_hosts.update({"127.0.0.1", "localhost"})
    httpd.local_hosts = local_hosts
    httpd.origins = {"http://" + h for h in local_hosts} | {OFFICIAL_ORIGIN}
    if args.page_url:
        page = urlparse(args.page_url)
        if page.scheme in ("http", "https") and page.hostname and not page.username:
            httpd.origins.add("%s://%s" % (page.scheme, page.netloc))
    if args.record_console:
        # Both HTTP and the child WS admission list are local-only in this mode.
        httpd.origins = {"http://" + h for h in local_hosts}
    httpd.demo_only = args.demo_only
    httpd.mgr = BridgeProc(args.ws_port, httpd.origins)
    httpd.mgr.record_console = args.record_console
    httpd.mgr.record_parent = args.private_parent
    httpd.verbose = args.verbose
    atexit.register(httpd.mgr.stop)
    for sig_name in ("SIGTERM", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, lambda *_a: sys.exit(0))
            except Exception:
                pass
    url = "http://127.0.0.1:%d/" % args.port
    print("CANoe Like bridge manager %s" % VERSION)
    print("  Page/API: %s" % url)
    print("  Bridge WS: ws://127.0.0.1:%d" % args.ws_port)
    if args.record_console:
        print("  ASC is off by default. Confirm start here after connecting. Before disconnecting type STOP and wait for VERIFIED.")
    print("  Press Ctrl+C to exit and stop the bridge")
    browser_timer = None
    if args.open_browser:
        browser_timer = threading.Timer(0.05, webbrowser.open, args=[args.page_url or url])
        browser_timer.daemon = True
        browser_timer.start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if browser_timer is not None:
            browser_timer.cancel()
        httpd.mgr.stop()
        httpd.server_close()


if __name__ == "__main__":
    main()

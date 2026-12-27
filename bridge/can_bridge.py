#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CANoe Like CAN to WebSocket bridge. Requires websockets and, for hardware, python-can.
Use --interface demo for software only. Browser settings override CLI defaults.

Example JSON messages from the browser:
        {"cmd":"start","interface":"pcan","channel":"PCAN_USBBUS1","bitrate":500000}
        {"cmd":"start","channels":[{"key":"pcan|PCAN_USBBUS1","interface":"pcan","channel":"PCAN_USBBUS1","bitrate":500000},
                                   {"key":"pcan|PCAN_USBBUS2","interface":"pcan","channel":"PCAN_USBBUS2","bitrate":250000}]}
        {"cmd":"stop"}
        {"cmd":"ping"}
        {"cmd":"tx","id":256,"ext":false,"data":[1,2,3],"channel_key":"pcan|PCAN_USBBUS2"}
    Bridge replies:
        {"type":"hello","version":"1.9","python_can":true}
        {"type":"status","state":"open|closed|error","interface":...,"channel":...,"bitrate":...}
        {"type":"frames","items":[{"t":1.234,"id":291,"ext":false,"dlc":8,"data":[..],"ch":0,"dir":"Rx"}]}  # dir Tx + src:"tx" = confirmed local Tx
        {"type":"stats","fps":123.4,"total":4567,"dropped":0,"errors":0,"load_pct":23.5,
         "queue":0,"queue_peak":12,"queue_max":50000,"bitrate":250000,
         "tx_cycle":[{"key":1,"sent":10,"last_sent_at":1700000000.0,"period_ms":100}]}
        # total/fps are Rx only. Load includes Tx. Count Rx, Tx and echo drops separately.
        # errors counts bus error frames. queue_peak covers one reporting window.
        {"type":"tx","ok":true,"id":256,"key":1,"target":"bus"}
"""

import argparse
import asyncio
import hmac
import json
import math
import os
import signal
import sys
import threading
import queue
import time
from collections import OrderedDict, deque
from pathlib import Path

# Load vendor DLLs alongside the bridge.
_here_str = str(Path(__file__).resolve().parent)
if _here_str not in os.environ.get("PATH", "").split(os.pathsep):
    os.environ["PATH"] = _here_str + os.pathsep + os.environ.get("PATH", "")
if hasattr(os, "add_dll_directory"):
    try:
        os.add_dll_directory(_here_str)
    except OSError:
        pass

# Embeddable Python omits the script directory in isolated mode.
# Make sibling helpers available explicitly.
if _here_str not in sys.path:
    sys.path.insert(0, _here_str)

try:
    import can
except Exception:  # pragma: no cover - Demo works without python-can.
    can = None

try:
    from websockets.asyncio.server import serve as ws_serve
except Exception:  # Support older websockets packages.
    from websockets.server import serve as ws_serve

from driver_errors import Diagnostic, bounded_detail, classify_open_error, detail_arg, reason_text, wire

from periodic_tx import CAPABILITY, COMMANDS, STATS_CAPABILITY, PeriodicTx, checked_frame

from bitrate import CUSTOM_BITRATE_CAPABILITY, DEFAULT_BITRATE, bus_bitrate_kwargs, parse_bitrate

BRIDGE_VERSION = "1.9"
BUS_STATS_CAPABILITY = "bus_stats_v1"
MULTI_CHANNEL_CAPABILITY = "multi_channel_v1"
MAX_CHANNELS = 8
SEND_BATCH = 300          # Maximum batch length
SEND_INTERVAL = 0.02      # Batch interval in seconds
MAX_QUEUE = 50000         # Bound memory for slow clients.
MAX_RECV_ERRORS = 50      # Consecutive failures before marking the channel unavailable.


def frame_bits(ext, dlc):
    """Estimate Classic CAN bits including interframe space and stuffing.
    Standard overhead is 47 bits, extended adds 20. Allow one stuff bit
    per five eligible bits. DLC 8 gives 130 or 154 bits. Actual stuffing depends on data.
    """
    dlc = max(0, min(8, int(dlc)))
    if ext:
        return 67 + 8 * dlc + (54 + 8 * dlc) // 5
    return 47 + 8 * dlc + (34 + 8 * dlc) // 5


def normalize_channels(cfg):
    """Normalize legacy single-bus and multi-channel start configs.

    Returns a list of channel dicts with a stable ``key`` used for frame
    attribution and TX routing (e.g. ``pcan|PCAN_USBBUS2``). Legacy
    configs without ``channels`` become a one-element list, so old pages
    and standalone CLI use behave exactly as before.
    """
    raw = cfg.get("channels")
    if raw is None:
        raw = [{
            "key": cfg.get("channel_key"),
            "interface": cfg.get("interface") or "demo",
            "channel": cfg.get("channel") or "",
            "bitrate": cfg.get("bitrate", DEFAULT_BITRATE),
            "demo_rate": cfg.get("demo_rate"),
        }]
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_CHANNELS:
        raise ValueError(Diagnostic("select_1_to_d_channels", "Select 1 to %d channels", MAX_CHANNELS))
    channels, keys, buses = [], set(), set()
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise ValueError(Diagnostic("invalid_channel_configuration", "Invalid channel configuration"))
        if entry.get("fd", False) is not False or entry.get("brs", False) is not False \
                or entry.get("data_bitrate") is not None:
            raise ValueError(Diagnostic("can_fd_initialization_is_unavailable_use", "CAN FD initialization is unavailable. Use Classic CAN."))
        iface = str(entry.get("interface") or "demo").lower()
        channel = entry.get("channel")
        channel = "" if channel is None else str(channel)
        if iface == "demo" and not channel:
            channel = "demo%d" % (i + 1)
        key = entry.get("key") or entry.get("channel_key") or "%s|%s" % (iface, channel)
        key = str(key)
        if not 1 <= len(key) <= 96:
            raise ValueError(Diagnostic("invalid_channel_identifier", "Invalid channel identifier"))
        bus_id = (iface, channel)
        if key in keys or bus_id in buses:
            raise ValueError(Diagnostic("duplicate_channel_s_s", "Duplicate channel: %s %s", iface, channel))
        keys.add(key)
        buses.add(bus_id)
        channels.append({
            "key": key,
            "index": i,
            "interface": iface,
            "channel": channel,
            "bitrate": parse_bitrate(entry.get("bitrate", cfg.get("bitrate", DEFAULT_BITRATE))),
            "demo_rate": entry.get("demo_rate", cfg.get("demo_rate")),
        })
    return channels


class ChannelState:
    """One opened bus inside a session: own thread, counters and TX lock."""

    def __init__(self, cfg):
        self.key = cfg["key"]
        self.index = cfg["index"]
        self.interface = cfg["interface"]
        self.channel = cfg["channel"]
        self.bitrate = cfg["bitrate"]
        self.demo_rate = cfg.get("demo_rate")
        self.bus = None
        self.thread = None
        self.stop_flag = threading.Event()
        self.tx_lock = threading.Lock()
        self.state = "closed"
        self.error = ""
        self.total = 0
        self.dropped = 0
        self.tx_confirmed = 0
        self.tx_dropped = 0
        self.echo_dropped = 0
        self.errors = 0
        self.recv_errors = 0
        self.bits_window = 0
        self.queue_peak = 0
        self.queued_ids = deque()
        self.rx_pending = 0
        self.stat_total = 0

    @property
    def pending(self):
        return len(self.queued_ids)

    def public(self):
        return {
            "key": self.key, "index": self.index,
            "interface": self.interface, "channel": self.channel,
            "bitrate": None if self.interface == "socketcan" else self.bitrate,
            "state": self.state,
        }


class FrameQueue:
    """One FIFO for all readers. Session holds the lock during mutations."""

    def __init__(self, maxsize):
        self.maxsize = maxsize
        self._frames = OrderedDict()
        self._next_id = 0

    def qsize(self):
        return len(self._frames)

    def empty(self):
        return not self._frames

    @staticmethod
    def _drop(ch, item):
        if item.get("dir") != "Tx":
            ch.dropped += 1
        elif item.get("src") == "tx":
            ch.tx_dropped += 1
        else:
            ch.echo_dropped += 1

    def put(self, ch, item, channels):
        # Idle buses reserve nothing. Only an arriving Rx can reclaim a
        # slot, and only if doing so reduces the backlog imbalance.
        if self.qsize() >= self.maxsize:
            longest = max(channels, key=lambda c: c.pending)
            if item.get("dir") == "Tx" or longest.pending <= ch.pending + 1:
                self._drop(ch, item)
                return
            # Evict the newest entry on that bus without reordering survivors.
            _, removed = self._frames.pop(longest.queued_ids.pop())
            if removed.get("dir") != "Tx":
                longest.rx_pending -= 1
            self._drop(longest, removed)

        self._next_id += 1
        self._frames[self._next_id] = (ch, item)
        ch.queued_ids.append(self._next_id)
        if item.get("dir") != "Tx":
            ch.rx_pending += 1
        ch.queue_peak = max(ch.queue_peak, ch.pending)

    def take_batch(self):
        batch = []
        deadline = time.monotonic() + SEND_INTERVAL
        while self._frames and len(batch) < SEND_BATCH and time.monotonic() < deadline:
            _, (ch, item) = self._frames.popitem(last=False)
            ch.queued_ids.popleft()
            if item.get("dir") != "Tx":
                ch.rx_pending -= 1
            batch.append(item)
        return batch


class Session:
    """One browser connection can own multiple channels."""

    def __init__(self, ws, loop):
        self.ws = ws
        self.loop = loop
        self._cfg = {}
        self.channels = [ChannelState(normalize_channels({})[0])]
        self.queue = FrameQueue(MAX_QUEUE)
        self._notices = []
        self._wake = asyncio.Event()
        self._draining = False
        self._handoff_lock = threading.Lock()
        self.rx_recorder = None
        self.record_closed = threading.Event()
        self.state = "closed"
        self.t0 = time.monotonic()
        self.queue_peak = 0      # Aggregate push queue peak.
        self.cycle = PeriodicTx(self.tx, self._cycle_error, route=self._cycle_route, on_late=self._cycle_late)

    # Aggregate counters keep the pre-multi-channel attribute/stats shape;
    # setters land on the first channel (unit tests, legacy callers).
    def _aggregate(self, name):
        return sum(getattr(ch, name) for ch in self.channels)

    def _set_first(self, name, value):
        if self.channels:
            setattr(self.channels[0], name, value)

    @property
    def cfg(self):
        return self._cfg

    @cfg.setter
    def cfg(self, value):
        self._cfg = dict(value or {})
        # Direct cfg assignment (tests / legacy) retargets the default
        # channel so stats use the configured interface/bitrate.
        if self.state != "open" and self.channels and "channels" not in self._cfg:
            ch = self.channels[0]
            if self._cfg.get("interface"):
                ch.interface = str(self._cfg["interface"]).lower()
            if self._cfg.get("channel") is not None:
                ch.channel = str(self._cfg.get("channel") or "")
            if self._cfg.get("bitrate"):
                ch.bitrate = parse_bitrate(self._cfg["bitrate"])
            ch.key = "%s|%s" % (ch.interface, ch.channel)

    @property
    def total(self):
        return self._aggregate("total")

    @total.setter
    def total(self, value):
        self._set_first("total", value)

    @property
    def dropped(self):
        return self._aggregate("dropped")

    @dropped.setter
    def dropped(self, value):
        self._set_first("dropped", value)

    @property
    def errors(self):
        return self._aggregate("errors")

    @errors.setter
    def errors(self, value):
        self._set_first("errors", value)

    @property
    def recv_errors(self):
        return self._aggregate("recv_errors")

    @recv_errors.setter
    def recv_errors(self, value):
        self._set_first("recv_errors", value)

    @property
    def bits_window(self):
        return self._aggregate("bits_window")

    @bits_window.setter
    def bits_window(self, value):
        self._set_first("bits_window", value)

    @property
    def bus(self):
        return self.channels[0].bus if self.channels else None

    @bus.setter
    def bus(self, value):
        if self.channels:
            self.channels[0].bus = value

    @property
    def thread(self):
        return self.channels[0].thread if self.channels else None

    @property
    def stop_flag(self):
        return self.channels[0].stop_flag if self.channels else threading.Event()

    def _cycle_route(self, frame):
        try:
            return self._channel_for(frame.get("channel_key", frame.get("channel")), required_open=True).key
        except ValueError as exc:
            raise RuntimeError(reason_text(exc)) from exc

    async def _cycle_late(self, key, entry, error):
        await self.ws.send(json.dumps({"type": "tx_cycle_late", "key": key,
                                       "generation": entry.generation, "channel_key": entry.channel,
                                       "ok": error is None, **(wire(error) if error is not None else {"message": None})}))

    async def _cycle_error(self, detail, key=None):
        await self.ws.send(json.dumps({"type": "tx_cycle_error", **wire(detail),
                                       "key": key, "final": self.cycle.failed_stats}))

    def _channel_for(self, ref=None, required_open=False):
        """Resolve a channel by stable key, index, or default (first)."""
        if ref is None or ref == "":
            found = self.channels[0] if self.channels else None
        elif isinstance(ref, int) and not isinstance(ref, bool):
            found = self.channels[ref] if 0 <= ref < len(self.channels) else None
        else:
            found = next((ch for ch in self.channels if ch.key == str(ref)), None)
        if found is None:
            raise ValueError(Diagnostic("channel_not_connected_s_connected_s", "Channel not connected: %s (connected: %s)",
                ref, ", ".join(ch.key for ch in self.channels) or "none"))
        if required_open and (found.state != "open" or found.stop_flag.is_set()):
            raise RuntimeError(Diagnostic("channel_unavailable_or_disconnected_s_s", "Channel unavailable or disconnected: %s %s", found.interface, found.channel))
        return found

    # Worker to event loop
    def _push(self, item, channel=None, *, count=False, bits=0, remote=False):
        if item.get("type") == "status":
            self.loop.call_soon_threadsafe(self._enqueue, item)
            return
        with self._handoff_lock:
            ch = channel or self._channel_for(item.get("channel_key"))
            if ch not in self.channels:  # late completion after a restart
                return
            if count:
                ch.total += 1
                # The interval and counter share this lock. No disk or display dependency.
                if self.rx_recorder is not None:
                    if remote:
                        self.rx_recorder.error = Diagnostic("unsupported_rtr", "RTR not supported")
                    else:
                        self.rx_recorder.offer(ch.index, item)
            if item.get("src") == "tx" and item.get("dir") == "Tx":
                ch.tx_confirmed += 1
            ch.bits_window += bits
            wake = self.queue.empty()
            self.queue.put(ch, item, self.channels)
            self.queue_peak = max(self.queue_peak, self.queue.qsize())
        # Never post one callback per frame behind a stalled event loop.
        if wake:
            try:
                self.loop.call_soon_threadsafe(self._wake.set)
            except RuntimeError:
                pass  # loop already closed

    def _enqueue(self, item):
        if item.get("type") == "status":
            self._notices.append(item)
            self._wake.set()
        else:
            self._push(item)

    # Receive
    def _channel_failed(self, ch):
        if ch not in self.channels or self.state != "open":
            return
        final = self.cycle.drop_channel(ch.key)
        failed = all(c.state != "open" or c.stop_flag.is_set() for c in self.channels)
        if failed:
            self.state = "error"
            final.extend(self.cycle.stats())
            self.cycle.clear()
        self._enqueue({"type": "status", "state": "error" if failed else "channel_error",
                       "channel_key": ch.key, "interface": ch.interface,
                       "channel": ch.channel, **wire(ch.error), "final": final})

    def _bus_loop(self, ch):
        consecutive_errors = 0
        while not ch.stop_flag.is_set():
            try:
                msg = ch.bus.recv(timeout=0.1)
            except Exception as exc:  # Device removal or other driver fault.
                # Retry transient errors, then stop only the failed channel.
                # Other channels continue receiving.
                consecutive_errors += 1
                ch.recv_errors += 1
                if consecutive_errors >= MAX_RECV_ERRORS:
                    ch.stop_flag.set()
                    ch.state = "error"
                    ch.error = detail_arg(exc)
                    self.loop.call_soon_threadsafe(self._channel_failed, ch)
                    return
                time.sleep(0.05)
                continue
            if msg is None:
                consecutive_errors = 0
                continue
            if getattr(msg, "is_error_frame", False):
                ch.errors += 1
                consecutive_errors = 0
                continue
            try:
                self._emit(msg.arbitration_id, bool(msg.is_extended_id), msg.dlc,
                           list(msg.data), ch.index, bool(msg.is_rx),
                           bool(msg.is_fd), bool(msg.bitrate_switch),
                           count=bool(msg.is_rx), channel=ch, remote=getattr(msg, "is_remote_frame", False))
                consecutive_errors = 0
            except Exception as exc:
                # Never die silently: count, retry, then report channel death.
                consecutive_errors += 1
                ch.recv_errors += 1
                if consecutive_errors >= MAX_RECV_ERRORS:
                    ch.stop_flag.set()
                    ch.state = "error"
                    ch.error = Diagnostic("receive_processing_failed_s", "Receive processing failed: %s", detail_arg(exc))
                    self.loop.call_soon_threadsafe(self._channel_failed, ch)
                    return
                time.sleep(0.05)

    def _emit(self, can_id, ext, dlc, data, ch=0, is_rx=True, fd=False, brs=False,
              count=True, src=None, channel=None, remote=False):
        if channel is None:
            try:
                channel = self._channel_for(ch)
            except ValueError:
                channel = self.channels[0]
        item = {
            "type": "frame",
            "t": round(time.monotonic() - self.t0, 6),
            "id": int(can_id),
            "ext": bool(ext),
            "fd": bool(fd),
            "brs": bool(brs),
            "dlc": int(dlc),
            "data": [int(b) for b in data],
            "ch": channel.index,
            "channel_key": channel.key,
            "channel_name": channel.channel,
            "interface": channel.interface,
            "dir": "Rx" if is_rx else "Tx",
        }
        if remote:
            item["rtr"] = True
        if src:
            item["src"] = src
        bits = frame_bits(ext, dlc) if is_rx or src == "tx" else 0
        self._push(item, channel, count=count, bits=bits, remote=remote)

    # Software Demo sources
    def _demo_loop(self, ch, rate):
        period = 1.0 / max(1.0, rate)
        nxt = time.monotonic()
        phase = ch.index * 1.7
        while not ch.stop_flag.is_set():
            t = time.monotonic() - self.t0
            fuel = 0 if t % 24 < 6 else 1 if t % 24 < 12 else 2 if t % 24 < 18 else 3
            speed = max(0.0, 20 + 26 * math.sin(t / 3.1 + phase) + 9 * math.sin(t / 0.7 + phase))
            dist = 1.2 + 1.1 * (1 + math.sin(t / 2.3 + phase))
            temp = 24 + 3 * math.sin(t / 11 + phase) + ch.index * 5
            sv = max(0, min(2000, int(round(speed * 10))))
            dv = max(0, min(6000, int(round(dist * 100))))
            tv = max(0, min(255, int(round(temp + 40))))
            # Same ID on every demo channel on purpose: the trace must
            # keep channels apart by channel, not by ID.
            self._emit(0x123, False, 8,
                       [fuel & 0x0F, sv & 0xFF, (sv >> 8) & 0xFF,
                        dv & 0xFF, (dv >> 8) & 0xFF, tv, ch.index, 0],
                       ch.index, True, channel=ch)
            nxt += period
            sleep = nxt - time.monotonic()
            if sleep > 0:
                ch.stop_flag.wait(sleep)
            else:
                nxt = time.monotonic()

    def _open_channel(self, ch):
        if ch.interface == "demo":
            rate = float(ch.demo_rate or 200)
            ch.thread = threading.Thread(target=self._demo_loop, args=(ch, rate), daemon=True)
            return
        if can is None:
            raise RuntimeError(Diagnostic("hardware_requires_python_can_run_pip", "Hardware requires python-can. Run pip install python-can."))
        kwargs = {"interface": ch.interface}
        if ch.channel not in (None, ""):
            kwargs["channel"] = int(ch.channel) if str(ch.channel).isdigit() else ch.channel
        kwargs.update(bus_bitrate_kwargs(ch.interface, ch.bitrate))
        exc = None
        try:
            ch.bus = can.Bus(**kwargs)
        except Exception as first:
            exc = first
            if ch.interface == "pcan":
                time.sleep(0.25)
                try:
                    ch.bus = can.Bus(**kwargs)
                    exc = None
                except Exception as second:
                    exc = second
        if exc is not None:
            if not str(exc).strip():
                raise RuntimeError(Diagnostic("cannot_open_channel_without_detail",
                    "Cannot open channel %s %s: driver reported an error without detail",
                    ch.interface, ch.channel))
            kind, text = classify_open_error(str(exc))
            detail = bounded_detail("%s %s: %s" % (ch.interface, ch.channel, exc))
            if text:
                raise RuntimeError(Diagnostic("s_driver_detail_s", "%s. Driver detail: %s", text, detail))
            raise RuntimeError(detail)
        ch.thread = threading.Thread(target=self._bus_loop, args=(ch,), daemon=True)

    # Session control
    async def start(self, cfg):
        await self.stop()
        if cfg.get("fd", False) is not False or cfg.get("brs", False) is not False or cfg.get("data_bitrate") is not None:
            raise ValueError(Diagnostic("can_fd_initialization_is_unavailable_use", "CAN FD initialization is unavailable. Use Classic CAN."))
        channel_cfgs = normalize_channels(cfg)
        self._draining = False
        self._cfg = dict(cfg)
        self._cfg["channels"] = channel_cfgs
        self._cfg["interface"] = channel_cfgs[0]["interface"]
        self._cfg["channel"] = channel_cfgs[0]["channel"]
        self._cfg["bitrate"] = channel_cfgs[0]["bitrate"]
        with self._handoff_lock:
            self.channels = [ChannelState(c) for c in channel_cfgs]
            self.queue = FrameQueue(self.queue.maxsize)
            self.queue_peak = 0
            self._notices.clear()
        self.t0 = time.monotonic()
        try:
            for ch in self.channels:
                self._open_channel(ch)
        except Exception:
            # All-or-nothing: a half-open multi-channel session would
            # silently receive on fewer buses than the page selected.
            await self.stop()
            raise
        for ch in self.channels:
            ch.stop_flag.clear()
            ch.state = "open"
            ch.thread.start()
        self.state = "open"

    async def stop(self):
        self.cycle.clear()
        for ch in self.channels:
            ch.stop_flag.set()
        for ch in self.channels:
            if ch.thread and ch.thread.is_alive():
                await self.loop.run_in_executor(None, ch.thread.join, 1.5)
            ch.thread = None
        for ch in self.channels:
            with ch.tx_lock:
                if ch.bus is not None:
                    try:
                        ch.bus.shutdown()
                    except Exception:
                        pass
                    ch.bus = None
            ch.state = "closed"
        self.state = "closed"

    def public_channels(self):
        return [ch.public() for ch in self.channels]

    # Transmit
    async def tx(self, msg, current=None):
        if self.state != "open":
            raise RuntimeError(Diagnostic("connect_to_the_bus_before_transmitting", "Connect to the bus before transmitting"))
        frame = checked_frame(msg)
        ref = frame.get("channel_key", msg.get("channel_key", msg.get("channel")))
        ch = self._channel_for(ref)
        if ch.state != "open" or ch.stop_flag.is_set():
            if current is not None:
                return "cancelled"
            raise RuntimeError(Diagnostic("channel_unavailable_or_disconnected_s_s", "Channel unavailable or disconnected: %s %s", ch.interface, ch.channel))
        can_id, ext, data = frame["id"], frame["ext"], frame["data"]
        if ch.interface == "demo":
            if current is not None and not current():
                return "cancelled"
            self._emit(can_id, ext, len(data), data, ch.index, False,
                       count=False, src="tx", channel=ch)
            return "demo"
        if can is None:
            raise RuntimeError(Diagnostic("hardware_transmission_requires_python_can", "Hardware transmission requires python-can"))

        def do_send():
            with ch.tx_lock:
                if current is not None and not current():
                    return "cancelled"
                if current is not None and ch.stop_flag.is_set():
                    return "cancelled"
                if ch.bus is None or ch.stop_flag.is_set():
                    raise RuntimeError(Diagnostic("cannot_transmit_on_disconnected_channel_s", "Cannot transmit on disconnected channel: %s %s", ch.interface, ch.channel))
                message = can.Message(arbitration_id=can_id, is_extended_id=ext,
                                      dlc=len(data), data=bytes(data), check=True,
                                      channel=ch.channel)
                ch.bus.send(message, timeout=0.05)
                return "bus"

        result = await self.loop.run_in_executor(None, do_send)
        if result == "bus":
            self._emit(can_id, ext, len(data), data, ch.index, False,
                       count=False, src="tx", channel=ch)
        return result

    # Push loop
    def _sample_stats(self, dt):
        channel_stats = []
        for ch in self.channels:
            total = ch.total
            fps = (total - ch.stat_total) / dt
            ch.stat_total = total
            bitrate = ch.bitrate if ch.interface != "socketcan" else None
            load_pct = None
            if bitrate:
                load_pct = round(min(100.0, ch.bits_window / (bitrate * dt) * 100), 1)
            ch.bits_window = 0
            queue_peak = ch.queue_peak
            ch.queue_peak = ch.pending
            channel_stats.append({
                "key": ch.key, "index": ch.index,
                "interface": ch.interface, "channel": ch.channel,
                "fps": round(fps, 1), "total": total,
                "dropped": ch.dropped, "errors": ch.errors,
                "tx_confirmed": ch.tx_confirmed,
                "tx_dropped": ch.tx_dropped, "echo_dropped": ch.echo_dropped,
                "recv_errors": ch.recv_errors,
                "load_pct": load_pct, "bitrate": bitrate,
                "queue": ch.pending, "queue_peak": queue_peak, "rx_queue": ch.rx_pending,
                "state": ch.state,
            })
        queue_peak = self.queue_peak
        depth = self.queue.qsize()
        self.queue_peak = depth
        return channel_stats, depth, queue_peak

    async def _finish_history(self, pump):
        # A reader or an already submitted send can still produce a last
        # frame. Keep the same pump (including its in-progress batch).
        while self.cycle.in_flight or any(ch.thread and ch.thread.is_alive()
                                          for ch in self.channels):
            await asyncio.sleep(0.005)
        self._draining = True
        self._wake.set()
        await pump

    async def close_history(self, pump):
        final = self.cycle.stats()
        self.cycle.clear()
        for ch in self.channels:
            ch.stop_flag.set()
        try:
            await asyncio.wait_for(self._finish_history(pump), timeout=0.5)
            drained = True
        except asyncio.TimeoutError:
            pump.cancel()
            drained = False
        with self._handoff_lock:
            fields = ("key", "total", "dropped", "tx_confirmed", "tx_dropped")
            counts = [{k: getattr(ch, k) for k in fields} for ch in self.channels]
        return {"type": "status", "state": "closed", "history_drained": drained,
                "channels": counts, "final": final}

    async def pump(self):
        last_stat = time.monotonic()
        while True:
            self._wake.clear()
            if self.queue.empty() and not self._notices:
                if self._draining:
                    return
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    pass
            with self._handoff_lock:
                batch = self.queue.take_batch()

            frames, notices = [], self._notices
            self._notices = []
            for item in batch:
                if item.get("type") == "frame":
                    item.pop("type")
                    frames.append(item)
                else:
                    notices.append(item)

            for n in notices:
                await self.ws.send(json.dumps(n))
            if frames:
                await self.ws.send(json.dumps({"type": "frames", "items": frames}))

            if not self.queue.empty():
                await asyncio.sleep(0)  # let controls run between batches
            now = time.monotonic()
            if now - last_stat >= 0.5:
                dt = now - last_stat
                last_stat = now
                with self._handoff_lock:
                    channel_stats, depth, queue_peak = self._sample_stats(dt)
                # Aggregate fields keep the old single-bus stats shape;
                # load is the busiest channel (loads of separate buses
                # must not be summed).
                loads = [c["load_pct"] for c in channel_stats if c["load_pct"] is not None]
                await self.ws.send(json.dumps({
                    "type": "stats",
                    "fps": round(sum(c["fps"] for c in channel_stats), 1),
                    **{field: sum(c[field] for c in channel_stats) for field in
                       ("total", "dropped", "tx_confirmed", "tx_dropped", "echo_dropped", "errors", "recv_errors")},
                    "handoff_pending": 0,  # frames now enter the FIFO directly
                    "load_pct": max(loads) if loads else None,
                    "bitrate": channel_stats[0]["bitrate"] if channel_stats else None,
                    "queue": depth,
                    "queue_peak": queue_peak,
                    "queue_max": self.queue.maxsize,
                    "channels": channel_stats,
                    "tx_cycle": self.cycle.stats(),
                }))


_STOP_EVENT = None
_OWNER = None
_MANAGED_TICKET = os.environ.get("CANOE_BRIDGE_TICKET")
_MANAGED_CONFIG = None
_STANDALONE_BITRATE = DEFAULT_BITRATE


async def handler(ws, *args):
    global _OWNER
    loop = asyncio.get_running_loop()
    sess = Session(ws, loop)
    tasks = []
    recording = None
    worker_failed = False

    async def supervise(run):
        nonlocal worker_failed
        try:
            await run()
        except Exception as exc:
            if worker_failed:
                return
            worker_failed = True
            sess.state = "error"
            sess.record_closed.set()
            for ch in sess.channels:
                ch.stop_flag.set()
            final = sess.cycle.stats()
            sess.cycle.clear()
            # The pump itself may be down. Notify directly, then close even
            # when the peer can no longer receive the status message.
            error = {"type": "status", "state": "error", "final": final,
                     **wire(Diagnostic("bridge_worker_stopped", "Bridge worker stopped: %s", detail_arg(exc)))}
            try:
                await asyncio.wait_for(ws.send(json.dumps(error)), timeout=0.25)
            finally:
                await ws.close(code=1011, reason="bridge worker stopped")

    origin = os.environ.get("CANOE_RECORD_ORIGIN")
    request = getattr(ws, "request", None)
    headers = request.headers if request else getattr(ws, "request_headers", {})
    local_record = bool(_MANAGED_TICKET and origin and headers.get("Origin") == origin
                        and not os.environ.get("CANOE_ASC_CONSOLE"))
    try:
        await ws.send(json.dumps({"type": "hello", "version": BRIDGE_VERSION,
                                  "python_can": can is not None,
                                  "capabilities": [CAPABILITY, STATS_CAPABILITY, BUS_STATS_CAPABILITY, MULTI_CHANNEL_CAPABILITY, "can_frame_flags_v1", "session_owner_v1", CUSTOM_BITRATE_CAPABILITY],
                                  "tx_frame_formats": ["classic"]}))
        async for raw in ws:
            if worker_failed:
                continue
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue
            cmd = msg.get("cmd")
            if cmd == "start":
                try:
                    if _OWNER is not None:
                        raise RuntimeError(Diagnostic("bus_busy", "Bus already in use. Disconnect the other session first."))
                    ticket = msg.get("ticket")
                    if _MANAGED_TICKET and (not isinstance(ticket, str) or not
                                           hmac.compare_digest(ticket.encode(), _MANAGED_TICKET.encode())):
                        raise RuntimeError(Diagnostic("invalid_ticket", "Invalid session ticket. Reconnect from the bus dialog."))
                    _OWNER = sess
                    if _MANAGED_CONFIG:
                        msg.update(_MANAGED_CONFIG)
                    else:
                        msg.setdefault("bitrate", _STANDALONE_BITRATE)
                    await sess.start(msg)
                    if _MANAGED_TICKET and os.environ.get("CANOE_ASC_CONSOLE") == "1":
                        try:
                            from record_console import enable
                            enable(sess, os.environ.get("CANOE_ASC_PARENT"))
                        except Exception:
                            print("[ASC] OFF · console unavailable", file=sys.stderr)
                    tasks = [asyncio.create_task(supervise(sess.pump)),
                             asyncio.create_task(supervise(sess.cycle.run))]
                    await ws.send(json.dumps({
                        "type": "status", "state": "open", "drain_on_stop": True, "local_record": local_record,
                        "interface": sess.cfg["interface"],
                        "channel": sess.cfg["channel"],
                        "bitrate": sess.cfg["bitrate"] if sess.cfg["interface"] != "socketcan" else None,
                        "channels": sess.public_channels(),
                    }))
                    print("[bridge] open channels=" + ", ".join(
                        "%s/%s@%s" % (c["interface"], c["channel"], c["bitrate"])
                        for c in sess.public_channels()))
                except Exception as exc:
                    await ws.send(json.dumps({"type": "status", "state": "error",
                                              **wire(exc)}))
                    print(f"[bridge] open failed: {exc}")
                    if _OWNER is sess and not tasks:
                        break
                continue
            if cmd == "ping":
                await ws.send(json.dumps({"type": "pong"}))
                continue
            if _OWNER is not sess:
                continue
            if local_record and set(msg) == {"cmd"} and cmd in (
                    "record_start", "record_pause", "record_resume", "record_stop", "record_export"):
                if cmd == "record_start" and (recording is None or recording.done()):
                    from record_console import record_local
                    controls = queue.Queue(maxsize=1)
                    recording = asyncio.create_task(record_local(sess, controls))
                elif recording and not recording.done() and not controls.full():
                    controls.put_nowait(cmd)
                continue
            if cmd == "stop":
                sess.record_closed.set()
                closed = await sess.close_history(tasks[0])
                if worker_failed:
                    break
                await asyncio.wait_for(ws.send(json.dumps(closed)), timeout=0.25)
                print("[bridge] closed")
                break
            elif isinstance(cmd, str) and cmd in COMMANDS:
                reply = {"type": "tx_cycle", "cmd": cmd, "request_id": msg.get("request_id")}
                try:
                    if cmd not in ("tx_cycle_stop", "tx_cycle_remove") and sess.state != "open":
                        raise RuntimeError(Diagnostic("connect_to_the_bus_before_transmitting", "Connect to the bus before transmitting"))
                    if cmd in ("tx_cycle_stop", "tx_cycle_remove", "tx_cycle_replace"):
                        reply["final"] = [r for r in sess.cycle.stats()
                                          if cmd != "tx_cycle_remove" or r["key"] == msg.get("key")]
                    reply.update(ok=True, active=sess.cycle.command(cmd, msg))
                    if cmd in ("tx_cycle_replace", "tx_cycle_upsert"):
                        reply["generations"] = {r["key"]: r["generation"] for r in sess.cycle.stats()
                                                if cmd == "tx_cycle_replace" or r["key"] == msg["row"]["key"]}
                    if cmd == "tx_cycle_replace" and sess.cycle.last_rejected:
                        reply["rejected"] = sess.cycle.last_rejected
                except (RuntimeError, ValueError) as exc:
                    # Per-row grading: a rejected row never stops other rows,
                    # and never keeps transmitting its old payload.
                    row = msg.get("row") if isinstance(msg.get("row"), dict) else {}
                    key = row.get("key") if cmd == "tx_cycle_upsert" else None
                    if type(key) is int and sess.state == "open":
                        reply["final"] = [r for r in sess.cycle.stats() if r["key"] == key]
                        sess.cycle.command("tx_cycle_remove", {"key": key})
                        reply.update(ok=False, key=key, **wire(exc))
                    else:
                        reply.update(ok=False, **wire(exc))
                await ws.send(json.dumps(reply))
            elif cmd == "tx":
                try:
                    target = await sess.tx(msg)
                    await ws.send(json.dumps({"type": "tx", "ok": True,
                                              "id": msg.get("id"), "ext": bool(msg.get("ext")),
                                              "key": msg.get("key"), "target": target,
                                              "channel_key": msg.get("channel_key")}))
                except Exception as exc:
                    await ws.send(json.dumps({"type": "tx", "ok": False,
                                              "id": msg.get("id"), "key": msg.get("key"),
                                              "channel_key": msg.get("channel_key"),
                                              **wire(exc)}))
    except Exception:
        pass
    finally:
        sess.record_closed.set()
        if recording:
            tasks.append(recording)
        sess.cycle.clear()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if _OWNER is sess:
            try:
                await sess.stop()
            finally:
                _OWNER = None
                if _MANAGED_TICKET:
                    _STOP_EVENT.set()


async def main_async(args):
    global _STOP_EVENT, _MANAGED_CONFIG, _STANDALONE_BITRATE
    _STANDALONE_BITRATE = parse_bitrate(args.bitrate)
    loop = asyncio.get_running_loop()
    _STOP_EVENT = asyncio.Event()

    def _request_stop(*_a):
        try:
            loop.call_soon_threadsafe(_STOP_EVENT.set)
        except Exception:
            pass

    for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _request_stop)
            except Exception:
                pass

    if _MANAGED_TICKET:
        origins = json.loads(os.environ["CANOE_BRIDGE_ORIGINS"])
        _MANAGED_CONFIG = {"interface": args.interface, "channel": args.channel, "bitrate": args.bitrate}
        if args.channels_json:
            _MANAGED_CONFIG["channels"] = json.loads(args.channels_json)
        def expire_unclaimed():
            if _OWNER is None:
                _STOP_EVENT.set()
        loop.call_later(20, expire_unclaimed)
    else:
        origins = [None, "https://canoe-like.pages.dev", "http://127.0.0.1:8766", "http://localhost:8766", *args.allow_origin]
    async with ws_serve(handler, args.host, args.port, origins=origins, max_queue=64, ping_interval=5, ping_timeout=5):
        print(f"[bridge] listening on ws://{args.host}:{args.port}")
        print(f"[bridge] python-can: {'available' if can else 'not installed (Demo only)'}")
        if args.interface:
            print(f"[bridge] Default interface: {args.interface} {args.channel or ''} {args.bitrate or ''}")
        await _STOP_EVENT.wait()
        # Exiting the server closes each socket; the owning handler releases the bus.



def _configure_stdio():
    """Use UTF-8 for Windows terminals and redirected output, including paths and driver errors."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def main():
    _configure_stdio()
    ap = argparse.ArgumentParser(description="CANoe Like CAN to WebSocket bridge")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--allow-origin", action="append", default=[], help="Additional allowed browser origin (standalone)")
    ap.add_argument("--interface", default="", help="pcan / kvaser / slcan / vector / socketcan / demo")
    ap.add_argument("--channel", default="", help="PCAN_USBBUS1 / 0 / COM3 / can0")
    ap.add_argument("--bitrate", type=int, default=DEFAULT_BITRATE, help="Classic CAN bitrate (bit/s, default 250000)")
    ap.add_argument("--channels-json", default="", help="Channel configuration JSON array from the manager")
    args = ap.parse_args()
    try:
        asyncio.run(main_async(args))
    except KeyboardInterrupt:
        print("\n[bridge] bye")


if __name__ == "__main__":
    main()

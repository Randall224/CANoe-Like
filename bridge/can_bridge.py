#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CANoe Like —— CAN 总线 → WebSocket 桥接服务

浏览器无法直接访问 PCAN / Kvaser / USB-CAN 这类 USB 设备，所以需要一个本机
小服务把总线帧转成 WebSocket 推给网页。

用法：
    # 用 PCAN，500 kbit/s
    python can_bridge.py --interface pcan --channel PCAN_USBBUS1 --bitrate 500000

    # 用 Kvaser（通道号 0）
    python can_bridge.py --interface kvaser --channel 0 --bitrate 500000

    # USB-CAN / SLCAN 串口
    python can_bridge.py --interface slcan --channel COM3 --bitrate 500000

    # 没有硬件时用内置演示信号
    python can_bridge.py --interface demo

依赖：python-can（真实硬件需要）；websockets。
    pip install python-can websockets

网页端在 Real Bus 对话框里填 ws://127.0.0.1:8765，选同样的接口/通道/波特率即可。
接口与通道也可以由网页下发（对话框里选什么就用什么），命令行参数只是默认值。

协议（JSON 文本帧）：
    客户端 → 服务端
        {"cmd":"start","interface":"pcan","channel":"PCAN_USBBUS1","bitrate":500000}
        {"cmd":"stop"}
        {"cmd":"ping"}
        {"cmd":"tx","id":256,"ext":false,"data":[1,2,3],"channel":0}
    服务端 → 客户端
        {"type":"hello","version":"1.1","python_can":true}
        {"type":"status","state":"open|closed|error","interface":...,"channel":...,"bitrate":...}
        {"type":"frames","items":[{"t":1.234,"id":291,"ext":false,"dlc":8,"data":[..],"ch":0,"dir":"Rx"}]}  # dir Tx + src:"tx" = 本机已确认发送
        {"type":"stats","fps":123.4,"total":4567,"dropped":0,"errors":0,"load_pct":23.5,
         "queue":0,"queue_peak":12,"queue_max":50000,"bitrate":250000,
         "tx_cycle":[{"key":1,"sent":10,"last_sent_at":1700000000.0,"period_ms":100}]}
        # total/fps 只计接收；load_pct 为总线负载估算（收+发，口径见 frame_bits），
        # dropped=桥接队列满丢弃，errors=总线错误帧，queue_peak=统计窗内队列峰值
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
import time
from pathlib import Path

# 允许免安装将 PCANBasic.dll 等厂商库直接放在 bridge\ 目录中
_here_str = str(Path(__file__).resolve().parent)
if _here_str not in os.environ.get("PATH", "").split(os.pathsep):
    os.environ["PATH"] = _here_str + os.pathsep + os.environ.get("PATH", "")
if hasattr(os, "add_dll_directory"):
    try:
        os.add_dll_directory(_here_str)
    except OSError:
        pass

# 便携 Python（embeddable 包）是 isolated 模式，脚本目录默认不在 sys.path，
# 而 driver_errors.py 就在脚本旁边 —— 显式加进去，免得退回原始报错。
if _here_str not in sys.path:
    sys.path.insert(0, _here_str)

try:
    import can
except Exception:  # pragma: no cover - 没装 python-can 时只能用 demo
    can = None

try:
    from websockets.asyncio.server import serve as ws_serve
except Exception:  # 兼容老版本 websockets
    from websockets.server import serve as ws_serve

try:  # 与 manager.py 共用的驱动错误翻译，缺文件时退化成原样报错
    from driver_errors import classify_open_error
except Exception:
    def classify_open_error(detail):
        return "unknown", ""

try:
    from .periodic_tx import CAPABILITY, COMMANDS, STATS_CAPABILITY, PeriodicTx, checked_frame
except ImportError:
    from periodic_tx import CAPABILITY, COMMANDS, STATS_CAPABILITY, PeriodicTx, checked_frame

from bitrate import CUSTOM_BITRATE_CAPABILITY, DEFAULT_BITRATE, bus_bitrate_kwargs, parse_bitrate

BRIDGE_VERSION = "1.6"
BUS_STATS_CAPABILITY = "bus_stats_v1"
SEND_BATCH = 300          # 一次最多合并多少帧
SEND_INTERVAL = 0.02      # 合并窗口（秒）
MAX_QUEUE = 50000         # 客户端太慢就丢帧，避免内存爆掉
MAX_RECV_ERRORS = 50      # recv 连续异常多少次才判定总线死亡（瞬时异常先重试）


def frame_bits(ext, dlc):
    """经典 CAN 一帧占用的总线比特数估算（总线负载口径）。

    标准帧固定开销 47 bit（SOF/ID/RTR/控制/CRC/ACK/EOF/IFS），扩展帧多
    20 bit（SRR/IDE/18 位扩展 ID）；数据 8*dlc；位填充按可填充区
    （标准 34+8*dlc、扩展 54+8*dlc）每 5 bit 估 1 个填充位。
    8 字节标准帧 = 130 bit、扩展帧 = 154 bit，与常用估算一致。
    实际填充随数据内容变化，所以负载率是估算值，不是精确测量。
    """
    dlc = max(0, min(8, int(dlc)))
    if ext:
        return 67 + 8 * dlc + (54 + 8 * dlc) // 5
    return 47 + 8 * dlc + (34 + 8 * dlc) // 5


class Session:
    """一个网页连接对应一个会话：开/关总线、收帧、批量推送。"""

    def __init__(self, ws, loop):
        self.ws = ws
        self.loop = loop
        self.bus = None
        self.tx_lock = threading.Lock()
        self.cfg = {}
        self.thread = None
        self.stop_flag = threading.Event()
        self.queue = asyncio.Queue(maxsize=MAX_QUEUE)
        self.state = "closed"
        self.t0 = time.monotonic()
        self.total = 0
        self.dropped = 0
        self.errors = 0          # 总线错误帧计数（以前静默跳过，看不见）
        self.recv_errors = 0     # recv 异常累计（瞬时异常重试，不立即断会话）
        self.bits_window = 0     # 统计窗内收+发比特数（负载估算）
        self.queue_peak = 0      # 统计窗内推送队列峰值（背压观测）
        self.cycle = PeriodicTx(self.tx, self._cycle_error)

    async def _cycle_error(self, detail):
        await self.ws.send(json.dumps({"type": "tx_cycle_error", "message": detail}))

    # ---------- 线程 → 事件循环 ----------
    def _push(self, item):
        try:
            self.loop.call_soon_threadsafe(self._enqueue, item)
        except RuntimeError:
            pass

    def _enqueue(self, item):
        try:
            self.queue.put_nowait(item)
            depth = self.queue.qsize()
            if depth > self.queue_peak:
                self.queue_peak = depth
        except asyncio.QueueFull:
            self.dropped += 1

    # ---------- 总线读取 ----------
    def _bus_loop(self):
        consecutive_errors = 0
        while not self.stop_flag.is_set():
            try:
                msg = self.bus.recv(timeout=0.1)
            except Exception as exc:  # 设备被拔掉等
                # 瞬时异常（驱动溢出/总线抖动）先重试：以前一次异常就断
                # 会话，页面表现为接收停摆、必须重连。连续失败到上限才
                # 判定总线死亡并上报。
                consecutive_errors += 1
                self.recv_errors += 1
                if consecutive_errors >= MAX_RECV_ERRORS:
                    self.stop_flag.set()
                    self.loop.call_soon_threadsafe(self.cycle.clear)
                    self._push({"type": "status", "state": "error", "message": str(exc)})
                    return
                time.sleep(0.05)
                continue
            consecutive_errors = 0
            if msg is None:
                continue
            if getattr(msg, "is_error_frame", False):
                self.errors += 1
                continue
            # Own-echo frames (is_rx False) are not counted as receive
            # traffic; the confirmed-send emit in tx() is their record.
            self._emit(msg.arbitration_id, bool(msg.is_extended_id), msg.dlc,
                       list(msg.data), msg.channel, bool(msg.is_rx),
                       bool(msg.is_fd), bool(msg.bitrate_switch),
                       count=bool(msg.is_rx))

    def _emit(self, can_id, ext, dlc, data, ch, is_rx, fd=False, brs=False,
              count=True, src=None):
        # total/fps are receive statistics: confirmed TX frames shown in
        # the trace do not inflate them. Bus load counts both directions,
        # but a driver own-echo (Tx without src) is the same physical
        # frame as the confirmed send, so it must not double-count.
        if count:
            self.total += 1
        if is_rx or src == "tx":
            self.bits_window += frame_bits(ext, dlc)
        item = {
            "type": "frame",
            "t": round(time.monotonic() - self.t0, 6),
            "id": int(can_id),
            "ext": bool(ext),
            "fd": bool(fd),
            "brs": bool(brs),
            "dlc": int(dlc),
            "data": [int(b) for b in data],
            "ch": ch if isinstance(ch, int) else 0,
            "dir": "Rx" if is_rx else "Tx",
        }
        if src:
            item["src"] = src
        self._push(item)

    # ---------- 演示信号（无硬件时用） ----------
    def _demo_loop(self, rate):
        period = 1.0 / max(1.0, rate)
        nxt = time.monotonic()
        while not self.stop_flag.is_set():
            t = time.monotonic() - self.t0
            fuel = 0 if t % 24 < 6 else 1 if t % 24 < 12 else 2 if t % 24 < 18 else 3
            speed = max(0.0, 20 + 26 * math.sin(t / 3.1) + 9 * math.sin(t / 0.7))
            dist = 1.2 + 1.1 * (1 + math.sin(t / 2.3))
            temp = 24 + 3 * math.sin(t / 11)
            sv = max(0, min(2000, int(round(speed * 10))))
            dv = max(0, min(6000, int(round(dist * 100))))
            tv = max(0, min(255, int(round(temp + 40))))
            self._emit(0x123, False, 8,
                       [fuel & 0x0F, sv & 0xFF, (sv >> 8) & 0xFF,
                        dv & 0xFF, (dv >> 8) & 0xFF, tv, 0, 0],
                       0, True)
            nxt += period
            sleep = nxt - time.monotonic()
            if sleep > 0:
                time.sleep(sleep)
            else:
                nxt = time.monotonic()   # 跟不上就重新对齐，避免越拖越远

    # ---------- 会话控制 ----------
    async def start(self, cfg):
        await self.stop()
        if cfg.get("fd", False) is not False or cfg.get("brs", False) is not False or cfg.get("data_bitrate") is not None:
            raise ValueError("CAN FD 通道初始化尚未开放；请使用经典 CAN")
        self.cfg = dict(cfg)
        iface = str(cfg.get("interface") or "demo").lower()
        channel = cfg.get("channel") or None
        bitrate = parse_bitrate(cfg.get("bitrate", DEFAULT_BITRATE))
        self.cfg["bitrate"] = bitrate
        self.t0 = time.monotonic()
        self.total = 0
        self.dropped = 0
        self.errors = 0
        self.recv_errors = 0
        self.bits_window = 0
        self.queue_peak = 0

        if iface == "demo":
            rate = float(cfg.get("demo_rate") or 200)
            self.thread = threading.Thread(target=self._demo_loop, args=(rate,), daemon=True)
        else:
            if can is None:
                raise RuntimeError("未安装 python-can，无法打开真实硬件：pip install python-can")
            kwargs = {"interface": iface}
            if channel not in (None, ""):
                kwargs["channel"] = int(channel) if str(channel).isdigit() else channel
            kwargs.update(bus_bitrate_kwargs(iface, bitrate))
            try:
                self.bus = can.Bus(**kwargs)
            except Exception as exc:
                if iface == "pcan":
                    time.sleep(0.25)
                    try:
                        self.bus = can.Bus(**kwargs)
                    except Exception as exc2:
                        exc = exc2
                    else:
                        exc = None
                if exc is not None:
                    # 把驱动原文翻成原因：被占用 / 参数不支持 / 找不到通道 ……
                    kind, text = classify_open_error(str(exc))
                    if text:
                        raise RuntimeError("%s。原始错误：%s" % (text, exc))
                    raise exc
            self.thread = threading.Thread(target=self._bus_loop, daemon=True)

        self.stop_flag.clear()
        self.state = "open"
        self.thread.start()

    async def stop(self):
        self.cycle.clear()
        self.stop_flag.set()
        if self.thread and self.thread.is_alive():
            await self.loop.run_in_executor(None, self.thread.join, 1.5)
        self.thread = None
        with self.tx_lock:
            if self.bus is not None:
                try:
                    self.bus.shutdown()
                except Exception:
                    pass
                self.bus = None
        self.state = "closed"

    # ---------- 发送 ----------
    async def tx(self, msg, current=None):
        if self.state != "open" or self.stop_flag.is_set():
            raise RuntimeError("请先连接总线再发送")
        frame = checked_frame(msg)
        can_id, ext, data = frame["id"], frame["ext"], frame["data"]
        if self.cfg.get("interface") == "demo":
            if current is not None and not current():
                return "cancelled"
            self._emit(can_id, ext, len(data), data, 0, False,
                       count=False, src="tx")
            return "demo"
        if can is None:
            raise RuntimeError("未安装 python-can，无法发送真实报文")

        def do_send():
            with self.tx_lock:
                if current is not None and not current():
                    return "cancelled"
                if self.bus is None or self.stop_flag.is_set():
                    raise RuntimeError("总线未打开，无法发送")
                message = can.Message(arbitration_id=can_id, is_extended_id=ext,
                                      dlc=len(data), data=bytes(data), check=True)
                self.bus.send(message, timeout=0.05)
                return "bus"

        result = await self.loop.run_in_executor(None, do_send)
        if result == "bus":
            # Show every confirmed send (single + each periodic frame) in
            # the trace as a Tx frame with its real timestamp/channel.
            # Failed sends raise before this and never appear.
            self._emit(can_id, ext, len(data), data, 0, False,
                       count=False, src="tx")
        return result

    # ---------- 推送循环 ----------
    async def pump(self):
        last_stat = time.monotonic()
        stat_total = 0
        while True:
            try:
                batch = [await asyncio.wait_for(self.queue.get(), timeout=0.5)]
            except asyncio.TimeoutError:
                batch = []
            deadline = time.monotonic() + SEND_INTERVAL
            while len(batch) < SEND_BATCH and time.monotonic() < deadline:
                try:
                    batch.append(self.queue.get_nowait())
                except asyncio.QueueEmpty:
                    break

            frames, notices = [], []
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

            now = time.monotonic()
            if now - last_stat >= 0.5:
                dt = now - last_stat
                fps = (self.total - stat_total) / dt
                stat_total = self.total
                last_stat = now
                # Bus load estimate over the same window. socketcan's
                # bitrate is system-configured and unknown here, so load
                # is null rather than a fabricated number.
                iface = str(self.cfg.get("interface") or "").lower()
                bitrate = self.cfg.get("bitrate") if iface != "socketcan" else None
                load_pct = None
                if bitrate:
                    load_pct = round(min(100.0, self.bits_window / (bitrate * dt) * 100), 1)
                self.bits_window = 0
                queue_peak = self.queue_peak
                self.queue_peak = self.queue.qsize()
                # tx_cycle carries the bridge-side per-row sent counts, so the
                # page can show real periodic progress instead of guessing.
                await self.ws.send(json.dumps({"type": "stats", "fps": round(fps, 1),
                                               "total": self.total, "dropped": self.dropped,
                                               "errors": self.errors,
                                               "recv_errors": self.recv_errors,
                                               "load_pct": load_pct, "bitrate": bitrate,
                                               "queue": self.queue.qsize(),
                                               "queue_peak": queue_peak,
                                               "queue_max": MAX_QUEUE,
                                               "tx_cycle": self.cycle.stats()}))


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
    try:
        await ws.send(json.dumps({"type": "hello", "version": BRIDGE_VERSION,
                                  "python_can": can is not None,
                                  "capabilities": [CAPABILITY, STATS_CAPABILITY, BUS_STATS_CAPABILITY, "can_frame_flags_v1", "session_owner_v1", CUSTOM_BITRATE_CAPABILITY],
                                  "tx_frame_formats": ["classic"]}))
        async for raw in ws:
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
                        raise RuntimeError("总线已被一个会话占用，请先断开")
                    ticket = msg.get("ticket")
                    if _MANAGED_TICKET and (not isinstance(ticket, str) or not
                                           hmac.compare_digest(ticket.encode(), _MANAGED_TICKET.encode())):
                        raise RuntimeError("连接凭据无效，请从 Real Bus 重新连接")
                    _OWNER = sess
                    if _MANAGED_CONFIG:
                        msg.update(_MANAGED_CONFIG)
                    else:
                        msg.setdefault("bitrate", _STANDALONE_BITRATE)
                    await sess.start(msg)
                    tasks = [asyncio.create_task(sess.pump()), asyncio.create_task(sess.cycle.run())]
                    await ws.send(json.dumps({
                        "type": "status", "state": "open",
                        "interface": msg.get("interface") or "demo",
                        "channel": msg.get("channel") or "",
                        "bitrate": sess.cfg["bitrate"] if (msg.get("interface") or "demo") != "socketcan" else None,
                    }))
                    print(f"[bridge] open interface={msg.get('interface')} "
                          f"channel={msg.get('channel')} bitrate={msg.get('bitrate')}")
                except Exception as exc:
                    await ws.send(json.dumps({"type": "status", "state": "error",
                                              "message": str(exc)}))
                    print(f"[bridge] open failed: {exc}")
                    if _OWNER is sess and not tasks:
                        break
                continue
            if cmd == "ping":
                await ws.send(json.dumps({"type": "pong"}))
                continue
            if _OWNER is not sess:
                continue
            if cmd == "stop":
                sess.cycle.clear()
                sess.stop_flag.set()
                await ws.send(json.dumps({"type": "status", "state": "closed"}))
                print("[bridge] closed")
                break
            elif isinstance(cmd, str) and cmd in COMMANDS:
                reply = {"type": "tx_cycle", "cmd": cmd, "request_id": msg.get("request_id")}
                try:
                    if cmd != "tx_cycle_stop" and (sess.state != "open" or sess.stop_flag.is_set()):
                        raise RuntimeError("请先连接总线再发送")
                    reply.update(ok=True, active=sess.cycle.command(cmd, msg))
                except (ValueError, RuntimeError) as exc:
                    sess.cycle.clear()
                    reply.update(ok=False, message=str(exc))
                await ws.send(json.dumps(reply))
            elif cmd == "tx":
                try:
                    target = await sess.tx(msg)
                    await ws.send(json.dumps({"type": "tx", "ok": True,
                                              "id": msg.get("id"), "ext": bool(msg.get("ext")),
                                              "key": msg.get("key"), "target": target}))
                except Exception as exc:
                    await ws.send(json.dumps({"type": "tx", "ok": False,
                                              "id": msg.get("id"), "key": msg.get("key"),
                                              "message": str(exc)}))
    except Exception:
        pass
    finally:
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
        def expire_unclaimed():
            if _OWNER is None:
                _STOP_EVENT.set()
        loop.call_later(20, expire_unclaimed)
    else:
        origins = [None, "https://canoe-like.pages.dev", "http://127.0.0.1:8766", "http://localhost:8766", *args.allow_origin]
    async with ws_serve(handler, args.host, args.port, origins=origins, max_queue=64, ping_interval=5, ping_timeout=5):
        print(f"[bridge] listening on ws://{args.host}:{args.port}")
        print(f"[bridge] python-can: {'可用' if can else '未安装（只有 demo 接口可用）'}")
        if args.interface:
            print(f"[bridge] 默认接口: {args.interface} {args.channel or ''} {args.bitrate or ''}")
        await _STOP_EVENT.wait()
        # Exiting the server closes each socket; the owning handler releases the bus.


def main():
    ap = argparse.ArgumentParser(description="CANoe Like CAN→WebSocket 桥接服务")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--allow-origin", action="append", default=[], help="额外允许的浏览器页面来源（独立运行时）")
    ap.add_argument("--interface", default="", help="pcan / kvaser / slcan / vector / socketcan / demo")
    ap.add_argument("--channel", default="", help="PCAN_USBBUS1 / 0 / COM3 / can0")
    ap.add_argument("--bitrate", type=int, default=DEFAULT_BITRATE, help="经典 CAN 波特率（bit/s，默认 250000）")
    args = ap.parse_args()
    try:
        asyncio.run(main_async(args))
    except KeyboardInterrupt:
        print("\n[bridge] bye")


if __name__ == "__main__":
    main()

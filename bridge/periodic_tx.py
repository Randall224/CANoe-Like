"""Per-WebSocket CAN scheduling on the local monotonic clock."""
import asyncio
from dataclasses import dataclass
import time

CAPABILITY = "tx_cycle_v1"
STATS_CAPABILITY = "tx_stats_v1"
MAX_ROWS = 256
COMMANDS = {"tx_cycle_replace", "tx_cycle_upsert", "tx_cycle_remove", "tx_cycle_stop"}


def checked_frame(payload):
    if not isinstance(payload, dict):
        raise ValueError("无效的 CAN 报文")
    # Reserve frame-format flags without advertising or silently emulating FD.
    fd, brs = payload.get("fd", False), payload.get("brs", False)
    if type(fd) is not bool or type(brs) is not bool or fd or brs:
        raise ValueError("当前只支持经典 CAN 发送，不能发送 CAN FD / BRS")
    can_id, ext, data = payload.get("id"), payload.get("ext"), payload.get("data")
    if type(ext) is not bool or type(can_id) is not int or not 0 <= can_id <= (0x1FFFFFFF if ext else 0x7FF):
        raise ValueError("CAN ID 或帧类型无效")
    if not isinstance(data, list) or len(data) > 8 or any(type(b) is not int or not 0 <= b <= 255 for b in data):
        raise ValueError("经典 CAN Data 必须包含 0 至 8 个有效字节")
    frame = {"id": can_id, "ext": ext, "data": data.copy()}
    # Multi-channel routing rides inside the frame so periodic entries keep
    # their destination across upserts; old single-bus frames omit it.
    channel_key = payload.get("channel_key")
    if channel_key is not None:
        if not isinstance(channel_key, str) or not 1 <= len(channel_key) <= 96:
            raise ValueError("发送通道无效")
        frame["channel_key"] = channel_key
    channel = payload.get("channel")
    if channel is not None:
        if type(channel) is not int or not 0 <= channel <= 63:
            raise ValueError("发送通道无效")
        frame["channel"] = channel
    return frame


def next_due(deadline, now, period):
    """Keep the original phase but do not replay missed slots."""
    return deadline + (max(0, now - deadline) // period + 1) * period


@dataclass
class Entry:
    frame: dict
    period_ns: int
    due_ns: int
    # Observability only: frames the driver/demo actually accepted for this
    # entry, and when the last one went out (epoch seconds). A cancelled
    # in-flight frame (edit/remove raced the send) is never counted.
    sent: int = 0
    last_sent_at: float = None


class PeriodicTx:
    def __init__(self, transmit, on_error, clock=time.monotonic_ns, wall_clock=time.time):
        self._transmit = transmit
        self._on_error = on_error
        self._clock = clock
        self._wall_clock = wall_clock
        self._changed = asyncio.Event()
        self._rows = {}

    @staticmethod
    def _key(value):
        if type(value) is not int or not 1 <= value <= 0x7FFFFFFF:
            raise ValueError("无效的周期报文编号")
        return value

    def _prepare(self, row, now, previous=None):
        if not isinstance(row, dict):
            raise ValueError("无效的周期配置")
        key = self._key(row.get("key"))
        ms = row.get("period_ms")
        if type(ms) is not int or not 50 <= ms <= 0x7FFFFFFF:
            raise ValueError("周期必须为 50 ms 至 2147483647 ms 的整数")
        period = ms * 1_000_000
        due = previous.due_ns if previous and previous.period_ns == period else now + period
        entry = Entry(checked_frame(row.get("frame")), period, due)
        if previous is not None:
            # An upsert (e.g. signal edit while cycling) keeps the row's
            # sent count; a fresh replace starts from zero and the page
            # treats the drop as a new bridge-side counter.
            entry.sent = previous.sent
            entry.last_sent_at = previous.last_sent_at
        return key, entry

    def stats(self):
        return [{"key": key, "sent": entry.sent,
                 "last_sent_at": entry.last_sent_at,
                 "period_ms": entry.period_ns // 1_000_000}
                for key, entry in sorted(self._rows.items())]

    def clear(self):
        self._rows.clear()
        self._changed.set()

    def command(self, command, payload):
        if command == "tx_cycle_stop":
            self.clear()
            return 0
        if command == "tx_cycle_remove":
            self._rows.pop(self._key(payload.get("key")), None)
        elif command == "tx_cycle_replace":
            rows = payload.get("rows")
            if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_ROWS:
                raise ValueError("周期配置必须有 1 至 256 条报文")
            now = self._clock()
            prepared = dict(self._prepare(row, now) for row in rows)
            if len(prepared) != len(rows):
                raise ValueError("周期配置中的报文编号重复")
            self._rows = prepared
        elif command == "tx_cycle_upsert":
            row = payload.get("row")
            key = row.get("key") if isinstance(row, dict) else None
            old = self._rows.get(key) if type(key) is int else None
            key, entry = self._prepare(row, self._clock(), old)
            if old is None and len(self._rows) >= MAX_ROWS:
                raise ValueError("周期报文已达 256 条")
            self._rows[key] = entry
        else:
            raise ValueError("不支持的周期命令")
        self._changed.set()
        return len(self._rows)

    async def run(self):
        while True:
            self._changed.clear()
            if not self._rows:
                await self._changed.wait()
                continue
            key, entry = min(self._rows.items(), key=lambda item: item[1].due_ns)
            deadline = entry.due_ns
            remaining = deadline - self._clock()
            if remaining > 0:
                try:
                    await asyncio.wait_for(self._changed.wait(), timeout=remaining / 1e9)
                    continue
                except asyncio.TimeoutError:
                    # A control update at the same time takes precedence over a stale frame.
                    if self._changed.is_set() or self._clock() < deadline:
                        continue
            def is_current():
                return self._rows.get(key) is entry
            if not is_current():
                continue
            # Advance before waiting on the driver so an in-flight edit inherits the next deadline.
            entry.due_ns = next_due(deadline, self._clock(), entry.period_ns)
            try:
                result = await self._transmit(entry.frame, current=is_current)
            except Exception as exc:
                # An adapter error stops all schedules for this connection; never auto-retry TX.
                self.clear()
                await self._on_error(str(exc))
                continue
            if result != "cancelled":
                # Count on the live entry: an upsert during the send swapped
                # in a successor that inherited the count, so credit that one.
                live = self._rows.get(key, entry)
                live.sent += 1
                live.last_sent_at = self._wall_clock()
            active = self._rows.get(key)
            if active is not None and active.period_ns == entry.period_ns and active.due_ns == entry.due_ns:
                active.due_ns = next_due(deadline, self._clock(), entry.period_ns)

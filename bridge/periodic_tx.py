"""Per-WebSocket CAN scheduling on the local monotonic clock."""
import asyncio
from dataclasses import dataclass
import time

if __package__:
    from .driver_errors import Diagnostic, reason_text, wire
else:
    from driver_errors import Diagnostic, reason_text, wire

CAPABILITY = "tx_cycle_v1"
STATS_CAPABILITY = "tx_stats_v1"
MAX_ROWS = 256
COMMANDS = {"tx_cycle_replace", "tx_cycle_upsert", "tx_cycle_remove", "tx_cycle_stop"}


def checked_frame(payload):
    if not isinstance(payload, dict):
        raise ValueError(Diagnostic("invalid_can_frame", "Invalid CAN frame"))
    # Reserve frame-format flags without advertising or silently emulating FD.
    fd, brs = payload.get("fd", False), payload.get("brs", False)
    if type(fd) is not bool or type(brs) is not bool or fd or brs:
        raise ValueError(Diagnostic("classic_can_transmission_only_can_fd", "Classic CAN transmission only. CAN FD / BRS is unsupported."))
    can_id, ext, data = payload.get("id"), payload.get("ext"), payload.get("data")
    if type(ext) is not bool or type(can_id) is not int or not 0 <= can_id <= (0x1FFFFFFF if ext else 0x7FF):
        raise ValueError(Diagnostic("invalid_can_id_or_frame_type", "Invalid CAN ID or frame type"))
    if not isinstance(data, list) or len(data) > 8 or any(type(b) is not int or not 0 <= b <= 255 for b in data):
        raise ValueError(Diagnostic("classic_can_data_must_contain_0", "Classic CAN Data must contain 0 to 8 valid bytes"))
    frame = {"id": can_id, "ext": ext, "data": data.copy()}
    # Multi-channel routing rides inside the frame so periodic entries keep
    # their destination across upserts; old single-bus frames omit it.
    channel_key = payload.get("channel_key")
    if channel_key is not None:
        if not isinstance(channel_key, str) or not 1 <= len(channel_key) <= 96:
            raise ValueError(Diagnostic("invalid_tx_channel", "Invalid Tx channel"))
        frame["channel_key"] = channel_key
    channel = payload.get("channel")
    if channel is not None:
        if type(channel) is not int or not 0 <= channel <= 63:
            raise ValueError(Diagnostic("invalid_tx_channel", "Invalid Tx channel"))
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
    channel: object
    generation: int
    # Observability only: frames the driver/demo actually accepted for this
    # entry, and when the last one went out (epoch seconds). A cancelled
    # in-flight frame (edit/remove raced the send) is never counted.
    sent: int = 0
    last_sent_at: float = None


class PeriodicTx:
    def __init__(self, transmit, on_error, clock=time.monotonic_ns, wall_clock=time.time,
                 route=None, on_late=None):
        self._transmit = transmit
        self._on_error = on_error
        self._clock = clock
        self._wall_clock = wall_clock
        self._changed = asyncio.Event()
        self._rows = {}
        self._generation = 0
        self._route = route or (lambda f: f.get("channel_key", f.get("channel", 0)))
        self._on_late = on_late
        self._busy = {}
        self.failed_stats = []
        self.last_rejected = []

    @staticmethod
    def _key(value):
        if type(value) is not int or not 1 <= value <= 0x7FFFFFFF:
            raise ValueError(Diagnostic("invalid_cyclic_row_identifier", "Invalid cyclic row identifier"))
        return value

    def _prepare(self, row, now, previous=None):
        if not isinstance(row, dict):
            raise ValueError(Diagnostic("invalid_cyclic_configuration", "Invalid cyclic configuration"))
        key = self._key(row.get("key"))
        ms = row.get("period_ms")
        if type(ms) is not int or not 50 <= ms <= 0x7FFFFFFF:
            raise ValueError(Diagnostic("period_must_be_an_integer_from", "Period must be an integer from 50 to 2147483647 ms"))
        period = ms * 1_000_000
        due = previous.due_ns if previous and previous.period_ns == period else now + period
        frame = checked_frame(row.get("frame"))
        channel = self._route(frame)
        self._generation += 1
        entry = Entry(frame, period, due, channel, self._generation)
        if previous is not None and previous.channel == channel:
            entry.generation = previous.generation
            # An upsert (e.g. signal edit while cycling) keeps the row's
            # sent count; a fresh replace starts from zero and the page
            # treats the drop as a new bridge-side counter.
            entry.sent = previous.sent
            entry.last_sent_at = previous.last_sent_at
        return key, entry

    @property
    def in_flight(self):
        return bool(self._busy)

    def stats(self):
        return [{"key": key, "sent": entry.sent, "generation": entry.generation,
                 "last_sent_at": entry.last_sent_at,
                 "period_ms": entry.period_ns // 1_000_000}
                for key, entry in sorted(self._rows.items())]

    def drop_channel(self, channel):
        final = [r for r in self.stats() if self._rows[r["key"]].channel == channel]
        for r in final:
            del self._rows[r["key"]]
        self._changed.set()
        return final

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
                raise ValueError(Diagnostic("select_1_to_256_cyclic_rows", "Select 1 to 256 cyclic rows"))
            # Per-row grading: valid rows start, invalid rows are rejected
            # individually instead of vetoing the whole batch.
            now = self._clock()
            prepared, rejected = {}, []
            for row in rows:
                key = row.get("key") if isinstance(row, dict) else None
                try:
                    k, entry = self._prepare(row, now)
                    if k in prepared:
                        raise ValueError(Diagnostic("duplicate_cyclic_row_identifier", "Duplicate cyclic row identifier"))
                    prepared[k] = entry
                except (ValueError, RuntimeError) as exc:
                    rejected.append({"key": key if type(key) is int else None,
                                     **wire(exc)})
            self._rows = prepared
            self.last_rejected = rejected
        elif command == "tx_cycle_upsert":
            row = payload.get("row")
            key = row.get("key") if isinstance(row, dict) else None
            old = self._rows.get(key) if type(key) is int else None
            key, entry = self._prepare(row, self._clock(), old)
            if old is None and len(self._rows) >= MAX_ROWS:
                raise ValueError(Diagnostic("limit_of_256_cyclic_rows_reached", "Limit of 256 cyclic rows reached"))
            self._rows[key] = entry
        else:
            raise ValueError(Diagnostic("unsupported_cyclic_command", "Unsupported cyclic command"))
        self._changed.set()
        return len(self._rows)

    async def _dispatch(self, key, entry):
        def current():
            return self._rows.get(key) is entry

        def same_run():
            active = self._rows.get(key)
            return active is not None and active.generation == entry.generation

        try:
            if not current():
                return
            deadline = entry.due_ns
            entry.due_ns = next_due(deadline, self._clock(), entry.period_ns)
            try:
                result = await self._transmit(entry.frame, current=current)
            except Exception as exc:
                if same_run():
                    # Stop only the failing row; other rows keep cycling.
                    self.failed_stats = [r for r in self.stats() if r["key"] == key]
                    self._rows.pop(key, None)
                    self._changed.set()
                    await self._on_error(reason_text(exc), key)
                elif self._on_late:
                    await self._on_late(key, entry, reason_text(exc))
                return
            if not same_run():
                if result != "cancelled" and self._on_late:
                    await self._on_late(key, entry, None)
                return
            active = self._rows[key]
            if result != "cancelled":
                active.sent += 1
                active.last_sent_at = self._wall_clock()
            if active.period_ns == entry.period_ns and active.due_ns == entry.due_ns:
                active.due_ns = next_due(deadline, self._clock(), entry.period_ns)
        finally:
            self._busy.pop(entry.channel, None)
            self._changed.set()

    async def run(self):
        # Only one in-flight send per physical channel. Never prequeue the
        # other due rows behind a blocked driver: edits and stop take priority.
        try:
            while True:
                self._changed.clear()
                ready = ((k, e) for k, e in self._rows.items() if e.channel not in self._busy)
                item = min(ready, key=lambda pair: pair[1].due_ns, default=None)
                if item is None:
                    await self._changed.wait()
                    continue
                key, entry = item
                remaining = entry.due_ns - self._clock()
                if remaining > 0:
                    try:
                        await asyncio.wait_for(self._changed.wait(), timeout=remaining / 1e9)
                    except asyncio.TimeoutError:
                        pass
                    continue
                self._busy[entry.channel] = asyncio.create_task(self._dispatch(key, entry))
        finally:
            pending = list(self._busy.values())
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            self._busy.clear()

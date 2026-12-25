import asyncio
import contextlib
import unittest

from bridge.periodic_tx import PeriodicTx, checked_frame, next_due


def row(key, can_id=0x123, data=None, period=50, ext=False):
    return {"key": key, "period_ms": period,
            "frame": {"id": can_id, "ext": ext, "data": [1] if data is None else data}}


class PeriodicConfigTests(unittest.TestCase):
    def test_late_slots_are_skipped_without_moving_phase(self):
        self.assertEqual(next_due(100, 100, 50), 150)
        self.assertEqual(next_due(100, 279, 50), 300)

    def test_raw_frame_validation_preserves_type_and_rejects_invalid_values(self):
        self.assertFalse(checked_frame(row(1)["frame"])["ext"])
        self.assertTrue(checked_frame(row(1, ext=True)["frame"])["ext"])
        for frame in (row(1, 0x800)["frame"], row(1,data=[256])["frame"], row(1,data=[True])["frame"],
                      {"id": 0, "data": [1]}, {"id": True, "ext": True, "data":[]},
                      row(1, data=[0]*9)["frame"], dict(row(1)["frame"], fd=True),
                      dict(row(1)["frame"], brs=True), dict(row(1)["frame"], fd="false")):
            with self.assertRaises(ValueError):
                checked_frame(frame)

    def test_batch_validation_atomic_and_update_preserves_other_deadlines(self):
        now = 10
        cycle = PeriodicTx(None, None, lambda: now)
        cycle.command("tx_cycle_replace", {"rows":[row(1),row(2,0x234,period=75)]})
        due1, due2 = [cycle._rows[k].due_ns for k in (1,2)]
        now += 17
        cycle.command("tx_cycle_upsert", {"row":row(1,data=[32])})
        self.assertEqual(cycle._rows[1].due_ns,due1)
        self.assertEqual(cycle._rows[2].due_ns,due2)
        self.assertEqual(cycle._rows[1].frame["data"],[32])
        # Per-row grading: bad rows rejected individually, good rows start.
        cycle.command("tx_cycle_replace", {"rows":[row(1),row(2,period=0)]})
        self.assertEqual(sorted(cycle._rows),[1])
        self.assertEqual([r["key"] for r in cycle.last_rejected],[2])
        cycle.command("tx_cycle_replace", {"rows":[row(1),row(1),row(3,0x234)]})
        self.assertEqual(sorted(cycle._rows),[1,3])
        self.assertEqual([r["key"] for r in cycle.last_rejected],[1])
        cycle.command("tx_cycle_remove", {"key":1})
        self.assertEqual(sorted(cycle._rows),[3])
        cycle.command("tx_cycle_stop", {})
        self.assertFalse(cycle._rows)


class PeriodicLoopTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.sent = asyncio.Queue()
        self.errors = asyncio.Queue()
        self.fail_next = False

        async def transmit(frame, current):
            if current():
                if self.fail_next:
                    raise RuntimeError("driver stopped")
                self.sent.put_nowait(frame)

        async def on_error(detail, key=None):
            self.errors.put_nowait(detail)

        self.cycle = PeriodicTx(transmit,on_error)
        self.worker = asyncio.create_task(self.cycle.run())

    async def asyncTearDown(self):
        self.worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await self.worker

    async def receive_id(self, can_id):
        async def wait():
            while True:
                frame = await self.sent.get()
                if frame["id"] == can_id:
                    return frame
        return await asyncio.wait_for(wait(),1.5)

    async def test_two_rows_continue_and_edit_independently_until_stop(self):
        self.cycle.command("tx_cycle_replace", {"rows":[row(1),row(2,0x234,period=70)]})
        self.assertEqual((await self.receive_id(0x123))["data"],[1])
        self.cycle.command("tx_cycle_upsert", {"row":row(1,data=[7])})
        self.assertEqual((await self.receive_id(0x123))["data"],[7])
        self.cycle.command("tx_cycle_remove", {"key":1})
        while not self.sent.empty():
            self.sent.get_nowait()
        for _ in range(2):
            self.assertEqual((await asyncio.wait_for(self.sent.get(),1))["id"],0x234)
        self.cycle.command("tx_cycle_stop",{})
        while not self.sent.empty():
            self.sent.get_nowait()
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(self.sent.get(),0.17)

    async def test_stats_count_accepted_frames_and_survive_upsert(self):
        self.cycle.command("tx_cycle_replace", {"rows":[row(1)]})
        await self.receive_id(0x123)
        await self.receive_id(0x123)
        stats = self.cycle.stats()
        self.assertEqual(len(stats), 1)
        self.assertGreaterEqual(stats[0]["sent"], 2)
        self.assertIsNotNone(stats[0]["last_sent_at"])
        self.assertEqual(stats[0]["period_ms"], 50)
        sent_before = stats[0]["sent"]
        self.cycle.command("tx_cycle_upsert", {"row":row(1,data=[9])})
        self.assertEqual(self.cycle.stats()[0]["sent"], sent_before)

    async def test_cancelled_frames_are_not_counted(self):
        async def cancelled(frame, current):
            return "cancelled"
        async def on_error(detail, key=None):
            pass
        cycle = PeriodicTx(cancelled, on_error)
        worker = asyncio.create_task(cycle.run())
        try:
            cycle.command("tx_cycle_replace", {"rows":[row(1)]})
            await asyncio.sleep(0.16)
            self.assertEqual(cycle.stats()[0]["sent"], 0)
            self.assertIsNone(cycle.stats()[0]["last_sent_at"])
        finally:
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker

    async def test_driver_failure_stops_only_failing_row_others_continue(self):
        # Fail only row 1's frame; row 2 must keep cycling.
        orig = self.cycle._transmit
        async def transmit(frame, current):
            if frame["id"] == 0x123:
                raise RuntimeError("driver stopped")
            await orig(frame, current)
        self.cycle._transmit = transmit
        self.cycle.command("tx_cycle_replace", {"rows":[row(1),row(2,0x234)]})
        self.assertEqual(await asyncio.wait_for(self.errors.get(),1),"driver stopped")
        self.assertEqual(sorted(self.cycle._rows),[2])
        self.assertEqual((await self.receive_id(0x234))["data"],[1])
        self.assertEqual((await self.receive_id(0x234))["data"],[1])


class IsolationTests(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, fail=False, hot_edit=False):
        entered, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
        errors = []
        async def transmit(frame, current):
            entered.set()
            await release.wait()
            finished.set()
            if fail:
                raise RuntimeError("late failure")
            return "bus"
        async def on_error(detail, key=None):
            errors.append(detail)
        cycle = PeriodicTx(transmit, on_error)
        task = asyncio.create_task(cycle.run())
        try:
            cycle.command("tx_cycle_replace", {"rows": [row(7)]})
            await asyncio.wait_for(entered.wait(), 1)
            if hot_edit:
                cycle.command("tx_cycle_upsert", {"row": row(7, data=[2], period=5000)})
            else:
                cycle.command("tx_cycle_stop", {})
                cycle.command("tx_cycle_replace", {"rows": [row(7, period=5000)]})
            release.set()
            await asyncio.wait_for(finished.wait(), 1)
            self.assertEqual(errors, [])
            self.assertEqual(cycle.stats()[0]["sent"], int(hot_edit))
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_late_success_after_restart(self):
        await self.exercise()

    async def test_late_failure_after_restart(self):
        await self.exercise(fail=True)

    async def test_success_during_hot_edit_credited_once(self):
        await self.exercise(hot_edit=True)

    async def test_one_blocked_channel_does_not_delay_another(self):
        release, other = asyncio.Event(), asyncio.Event()
        async def transmit(frame, current):
            if frame["channel_key"] == "A":
                await release.wait()
            else:
                other.set()
        cycle = PeriodicTx(transmit, None)
        task = asyncio.create_task(cycle.run())
        try:
            rows = [row(1), row(2)]
            for item, key in zip(rows, ("A", "B")):
                item["frame"]["channel_key"] = key
            cycle.command("tx_cycle_replace", {"rows": rows})
            await asyncio.wait_for(other.wait(), .4)
        finally:
            release.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

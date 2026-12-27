"""No adapter, network or persistent user data. Integration needs an approved base."""
import asyncio
import contextlib
import errno
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'bridge'))
import asc_record as asc
import record_console as demo
import can_bridge as bridge


def frame(ch, t, data):
    return dict(interface='demo', type='frame', dir='Rx', fd=False, ch=ch,
                t=t, id=13, ext=bool(ch), data=data, dlc=len(data))


class Conversion(unittest.TestCase):
    def test_reject_non_data(self):
        for flag in [dict(fd=True), dict(rtr=True), dict(_rtr=True),
                     dict(dir='Tx'), dict(dlc=4),dict(id=2048)]:
            with self.assertRaises(ValueError):
                asc.row(1,dict(frame(0,0,[]),**flag))


@unittest.skipUnless(sys.platform=='linux' and os.getenv('DEMO_TEST_BASE'),
                     'needs Linux and an explicit private test base')
class Recording(unittest.TestCase):
    def setUp(self):
        self.base=os.environ['DEMO_TEST_BASE']
        stack=contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.tmp=Path(stack.enter_context(tempfile.TemporaryDirectory(dir=self.base)))
        self.root=stack.enter_context(demo.destination(self.tmp))
        self.rec=asc.Recorder(self.root,2)
        self.addCleanup(self.abort)

    def abort(self):
        if not self.rec.closing.is_set():
            with self.assertRaises(RuntimeError):
                self.rec.finish([],[],False)

    def feed(self):
        for ch,t,data in [(1,.200001,[1,2,3,4,5,255]),(0,.200001,[]),(0,.1,list(range(8)))]:
            self.assertTrue(self.rec.offer(ch,frame(ch,t,data)))

    def finish(self):
        return self.rec.finish([0,0],[2,1],True)

    def test_order_and_stop(self):
        with patch.object(asc,'RUN',1):
            self.feed()
            out=self.finish()
        self.assertEqual(out.read_bytes(),asc.HEADER +
            b'0.100000 1 00D Rx d 8 00 01 02 03 04 05 06 07\r\n'
            b'0.200001 2 00Dx Rx d 6 01 02 03 04 05 FF\r\n0.200001 1 00D Rx d 0\r\n')
        self.assertEqual(json.loads((self.root/'verify.json').read_text())['sha256'],asc.file_digest(out))
        self.assertFalse(self.rec.offer(0,frame(0,0,[])))
        with self.assertRaises(RuntimeError):
            self.finish()

    def test_space(self):
        self.feed()
        with patch.object(asc,'need',side_effect=OSError(errno.ENOSPC,'no space')):
            with self.assertRaisesRegex(RuntimeError,'no space'):
                self.finish()
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_budget_preflight(self):
        with patch.object(asc.shutil,'disk_usage') as disk:
            disk.return_value.free=asc.RESERVE
            with self.assertRaises(OSError):
                asc.need(self.root,1)

    def test_quota(self):
        self.feed()
        with patch.object(asc,'sync',side_effect=OSError(errno.EDQUOT,'quota')):
            with self.assertRaises(OSError):
                self.finish()
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_corrupt_readback(self):
        self.feed()
        with patch.object(asc,'file_digest',return_value='bad'):
            with self.assertRaises(ValueError):
                self.finish()
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_conflict(self):
        self.feed()
        target=self.root/'Receive.asc'
        target.write_bytes(b'prior')
        with self.assertRaises(FileExistsError):
            self.finish()
        self.assertEqual(target.read_bytes(),b'prior')

    def test_mismatch(self):
        self.feed()
        with self.assertRaises(RuntimeError):
            self.rec.finish([0,0],[2,2],True)
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_backpressure(self):
        with patch.object(self.rec.queue,'put_nowait',side_effect=queue.Full):
            self.assertFalse(self.rec.offer(0,frame(0,0,[])))
        with self.assertRaisesRegex(RuntimeError,'queue full'):
            self.finish()
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_directory(self):
        alias=self.tmp/'alias'
        alias.symlink_to(self.tmp)
        with self.assertRaises(ValueError), demo.destination(alias):
            self.fail('link accepted')
        self.assertEqual(self.root.stat().st_mode & 0o777,0o700)

    def test_failed_final_sync_is_not_success(self):
        self.feed()
        real_sync=os.fsync
        def fail_directory(fd):
            import stat
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError(errno.EIO,'directory sync failed')
            return real_sync(fd)
        with patch.object(asc.os,'fsync',side_effect=fail_directory):
            with self.assertRaisesRegex(OSError,'directory sync failed'):
                self.finish()
        self.assertEqual(asc.file_digest(self.root/'Receive.asc'),
                         json.loads((self.root/'verify.json').read_text())['sha256'])

    def session(self):
        import threading
        loop=asyncio.new_event_loop()
        self.addCleanup(loop.close)
        s=bridge.Session(None,loop)
        s.channels=[bridge.ChannelState(c) for c in bridge.normalize_channels({
            'channels':[dict(interface='demo',channel=x) for x in ('demo1','demo2')]})]
        s.state='open'
        for ch in s.channels:
            ch.state='open'
            ch.thread=threading.current_thread()
        return s

    def test_stop_boundaries_silent_channel_and_tx_exclusion(self):
        s=self.session()
        c=s.channels[0]
        s._push(frame(0,0,[]),c,count=True)
        gate=demo.Interval(s,self.rec)
        gate.attach()
        s._push(dict(frame(0,.1,[]),dir='Tx'),c,count=False)
        s._push(frame(0,.2,[33]),c,count=True)
        counts,normal=gate.detach(True)
        s._push(frame(0,.3,[44]),c,count=True)
        out=self.rec.finish(gate.start,counts,normal)
        self.assertEqual(out.read_bytes(),asc.HEADER+b'0.200000 1 00D Rx d 1 21\r\n')
        info=json.loads((self.root/'verify.json').read_text())
        self.assertEqual((info['start_rx'],info['end_rx']),([1,0],[2,0]))
        self.assertEqual(c.total,3)

    def test_errors_do_not_break_receive(self):
        s=self.session()
        gate=demo.Interval(s,self.rec)
        gate.attach()
        for i in range(6):
            s._push(frame(0,i,[]),s.channels[0],count=True,remote=i==1)
        counts,ok=gate.detach(True)
        self.assertEqual((counts,s.queue.qsize()),([6,0],6))
        with self.assertRaisesRegex(RuntimeError,'RTR'):
            self.rec.finish(gate.start,counts,ok)
        self.assertFalse((self.root/'Receive.asc').exists())

    def test_channel_fault_aborts_only_recording(self):
        s=self.session()
        gate=demo.Interval(s,self.rec)
        gate.attach()
        s._push(frame(0,.2,[33]),s.channels[0],count=True)
        s.channels[1].recv_errors+=1
        counts,ok=gate.detach(True)
        self.assertFalse(ok)
        with self.assertRaises(RuntimeError):
            self.rec.finish(gate.start,counts,ok)
        self.assertEqual(s.state,'open')

    def test_disconnect_before_stop(self):
        s=self.session()
        gate=demo.Interval(s,self.rec)
        gate.attach()
        s._push(frame(1,0,[]),s.channels[1],count=True)
        s.record_closed.set()
        counts,normal=gate.detach(True)
        self.assertFalse(normal)
        with self.assertRaises(RuntimeError):
            self.rec.finish(gate.start,counts,normal)
        self.assertIsNone(s.rx_recorder)

    def test_pause_excludes_gap_and_stop_seals_until_export(self):
        s = self.session()
        commands = queue.Queue()
        stages = []

        def report(state, count, path=None, message=None, code=None, args=None, cause=None):
            stages.append(state)
            if state == 'RECORDING':
                t = 1 if len(stages) == 1 else 3
                s._push(frame(0,t,[t]),s.channels[0],count=True)
                commands.put('record_pause' if t == 1 else 'record_stop')
            elif state == 'PAUSED':
                s._push(frame(0,2,[2]),s.channels[0],count=True)
                commands.put('record_resume')
            elif state == 'STOPPED':
                self.assertIsNone(s.rx_recorder)
                if message:
                    self.assertEqual(code, 'export_canceled' if 'FINALIZING' not in stages else 'export_failed')
                    self.assertIn('Canceled' if 'FINALIZING' not in stages else 'already exists', message)
                    if code == 'export_failed':
                        self.assertEqual(cause, {'code':'file_already_exists_choose_another_name', 'args':[]})
                        self.assertEqual(args, ['File already exists. Choose another name.'])
                    commands.put('record_export')
                    return
                self.assertFalse(list(self.tmp.rglob('Receive.asc')))
                s._push(frame(0,4,[4]),s.channels[0],count=True)
                commands.put('record_start')  # cannot append to a sealed recording
                commands.put('record_export')
            elif state == 'VERIFIED':
                self.assertEqual(path, Path(dest)/'result.asc')
                self.assertEqual(count,[2,0])
                self.assertEqual(path.read_bytes(),asc.HEADER+
                    b'1.000000 1 00D Rx d 1 01\r\n3.000000 1 00D Rx d 1 03\r\n')
                self.assertEqual(s.channels[0].total,4)
                source, = self.tmp.rglob('Receive.asc')
                with self.assertRaises(FileExistsError):
                    demo.save_copy(source, path, s.record_closed)
                self.assertEqual(source.read_bytes(), path.read_bytes())

        with tempfile.TemporaryDirectory() as dest, patch.dict(os.environ,CANOE_ASC_PARENT=str(self.tmp)):
            existing = Path(dest)/'original.asc'
            existing.write_bytes(b'unchanged')
            with patch.object(demo, 'choose_target', side_effect=[None, existing, Path(dest)/'result.asc']):
                demo.collect(s,commands,report)
            self.assertEqual(existing.read_bytes(), b'unchanged')
        self.assertEqual(stages,['RECORDING','PAUSED','RECORDING','STOPPED','STOPPED',
                                'FINALIZING','STOPPED','FINALIZING','VERIFIED'])

    def test_retry_sealed_export_after_partial_data_and_receipt(self):
        self.feed()
        self.rec.seal()
        self.addCleanup(self.rec.close)
        original = asc.put_bytes
        for receipt in (False, True):
            def interrupt(f, data):
                if data != asc.HEADER and data.startswith(b'{') == receipt:
                    original(f, data[:3])
                    raise OSError(errno.ENOSPC, 'partial write')
                original(f, data)
            with patch.object(asc,'put_bytes',interrupt), self.assertRaisesRegex(OSError,'partial write'):
                self.rec.export([0,0])
            self.assertFalse((self.root/'Receive.asc').exists())
        out=self.rec.export([0,0])
        self.assertEqual(len(out.read_bytes().splitlines()),5)
        self.assertEqual(json.loads((self.root/'verify.json').read_bytes())['sha256'],asc.file_digest(out))

    def test_retry_after_directory_sync_rechecks_prior_result(self):
        import stat
        self.feed()
        self.rec.seal()
        self.addCleanup(self.rec.close)
        original = os.fsync
        def fail_directory(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError(errno.EIO, 'sync failed')
            return original(fd)
        with patch.object(asc.os,'fsync',fail_directory), self.assertRaisesRegex(OSError,'sync failed'):
            self.rec.export([0,0])
        target = self.root/'Receive.asc'
        prior=target.read_bytes()
        target.write_bytes(b'bad')
        with self.assertRaises(ValueError):
            self.rec.export([0,0])
        self.assertEqual(target.read_bytes(),b'bad')
        target.write_bytes(prior)
        self.assertEqual(self.rec.export([0,0]),target)

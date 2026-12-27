"""Exercise production serializers using only synthetic drivers and local data."""
import asyncio
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridge'))
import asc_record
import can_bridge
import manager
import record_console


class Socket:
    def __init__(self, *requests):
        self.requests = requests
        self.events = []

    async def __aiter__(self):
        for req in self.requests:
            yield json.dumps(req)

    async def send(self, text):
        self.events.append(json.loads(text))


def probe(detail):
    driver = SimpleNamespace(
        detect_available_configs=lambda *a, **kw: [{'channel': '7'}],
        Bus=Mock(side_effect=RuntimeError(detail)))
    with patch.dict(sys.modules, can=driver), patch.object(manager, 'INTERFACES', [('kvaser', 'Kvaser')]):
        device = manager.detect_devices()['devices'][0]
    socket = Socket({'cmd': 'start', 'interface': 'kvaser', 'channel': '7'})
    with patch.object(can_bridge, 'can', driver):
        asyncio.run(can_bridge.handler(socket))
    return device, socket.events[-1]


def start_error(data, mgr=None):
    handler = object.__new__(manager.ManagerHandler)
    handler.headers = {'Host':'127.0.0.1'}
    handler.path = '/api/bridge/start'
    handler.server = SimpleNamespace(mgr=mgr or Mock(), demo_only=True)
    handler._allowed_request = lambda **kw: True
    handler._send = Mock()
    handler._body = lambda: data
    handler.do_POST()
    return json.loads(json.dumps(handler._send.call_args.args))


class Diagnostics(unittest.TestCase):
    def test_open_and_detection_preserve_driver_detail(self):
        detail = 'not found $& 未连接（数据）.dll ' + 'Δ' * 95
        for event in probe(detail):
            self.assertEqual(event['code'], 's_driver_detail_s')
            self.assertEqual(event['cause'], {'code':'channel_not_found_check_the_device', 'args':[]})
            self.assertTrue(event['args'][1].endswith(detail))
            self.assertTrue(event.get('message', event.get('reason')).endswith(detail))

    def test_unknown_driver_is_not_a_translation_key(self):
        device, failure = probe('已取消，仍可导出')
        self.assertEqual(device['cause']['code'], 'cannot_open_channel')
        self.assertEqual(failure['code'], 'raw')
        self.assertTrue(failure['message'].endswith('已取消，仍可导出'))

    def test_http_validation(self):
        for body, code, args in [
            ({'channels': []}, 'select_1_to_8_channels', []),
            ({'interface':'已取消，仍可导出'}, 'unknown_interface', ['已取消，仍可导出']),
            ({'channels':[{'interface':'demo', 'bitrate':0}]}, 'bitrate_must_be_an_integer_from', []),
            ({'channels':[{'interface':'demo','key':'$&'}]*2}, 'duplicate_or_invalid_channel', ['$&']),
        ]:
            with self.subTest(code=code):
                status, payload = start_error(body)
                self.assertEqual(status, 400)
                self.assertEqual((payload['code'],payload['args']), (code, args))

    def test_tx_and_cycle_errors(self):
        ws = Socket({'cmd':'start','interface':'demo'}, {'cmd':'tx','id':-1}, {'cmd':'tx_cycle_replace', 'rows':[]})
        asyncio.run(can_bridge.handler(ws))
        failures = [event for event in ws.events if event.get('ok') is False]
        self.assertEqual([e['code'] for e in failures], [
            'invalid_can_id_or_frame_type', 'select_1_to_256_cyclic_rows'])

    def test_launch_failure_has_safe_serializable_parameters(self):
        detail = 'C:\\未连接（驱动）\\$&.exe'
        with patch.object(manager, '_port_open', return_value=False), \
                patch.object(manager.subprocess, 'Popen', side_effect=OSError(detail)):
            status, event = start_error({'interface':'demo'}, manager.BridgeProc())
        self.assertEqual(status, 500)
        self.assertEqual(event['code'], 'bridge_startup_failed_s')
        self.assertEqual(event['args'], [detail])
        self.assertTrue(event['error'].endswith(detail))

    def test_unclassified_exceptions_are_always_literal(self):
        from driver_errors import wire
        literal = 'Invalid Tx channel'
        self.assertEqual(wire(RuntimeError(literal)), {'message':literal, 'code':'raw'})

    def test_bridge_fallback_templates_match_english_catalog(self):
        # CI runs Node and Python. Check *production call sites* against the
        # actual English catalog, including their positional argument count.
        import ast
        import re
        import shutil
        import subprocess
        if not shutil.which('node'):
            self.skipTest('Node is needed to load the JavaScript catalog')
        root = Path(__file__).resolve().parents[1]
        catalog = json.loads(subprocess.check_output([
            'node', '-e', "const {language}=require('./tests/language.cjs');"
            "console.log(JSON.stringify(language('en').window.CANLanguages.en.diagnostics))"
        ], cwd=root))
        for source in (root / 'bridge').glob('*.py'):
            tree = ast.parse(source.read_text(encoding='utf-8'))
            for call in ast.walk(tree):
                if not isinstance(call, ast.Call) or getattr(call.func, 'id', None) != 'Diagnostic':
                    continue
                code, template, *args = call.args
                with self.subTest(module=source.name, line=call.lineno):
                    indices = iter(range(len(args)))
                    pattern = re.sub('%[ds]', lambda _: '{arg%d}' % next(indices), template.value)
                    self.assertEqual(list(indices), [])
                    self.assertEqual(catalog[code.value], pattern)


class TypedBridgeFixes(unittest.TestCase):
    """Regression tests for authored/empty/surrogate/bounded/manager errors."""

    def test_authored_record_errors_are_typed(self):
        from driver_errors import wire
        cases = []
        with patch.object(record_console, 'sys', SimpleNamespace(platform='win32')):
            with self.assertRaises(ValueError) as caught:
                with record_console.destination('/tmp'):
                    pass
            cases.append((caught.exception, 'windows_destination_is_fixed',
                          'Windows destination is fixed'))
        with patch.object(record_console, 'sys', SimpleNamespace(platform='darwin')):
            with self.assertRaises(ValueError) as caught:
                with record_console.destination():
                    pass
            cases.append((caught.exception, 'record_unsupported_platform',
                          'unsupported platform'))
        root = Path(__file__).resolve().parents[1]
        with self.assertRaises(ValueError) as caught:
            with record_console.destination(str(root)):
                pass
        cases.append((caught.exception, 'record_output_inside_app',
                      'output must be outside the manager web root'))
        with self.assertRaises(ValueError) as caught:
            asc_record.Recorder(root, 0)
        cases.append((caught.exception, 'record_invalid_channel_count',
                      'invalid channel count'))
        for exc, code, message in cases:
            with self.subTest(code=code):
                self.assertEqual(wire(exc),
                                 {'message': message, 'code': code, 'args': []})

    def test_no_plain_string_authored_raises_outside_terminal_updater(self):
        # self_update errors go to the local terminal only, never to the page;
        # every other bridge module must raise typed Diagnostic errors so a
        # Chinese page never receives raw authored English.
        import ast
        bridge = Path(__file__).resolve().parents[1] / 'bridge'
        offenders = []
        for source in sorted(bridge.glob('*.py')):
            if source.name == 'self_update.py':
                continue
            for node in ast.walk(ast.parse(source.read_text(encoding='utf-8'))):
                if not isinstance(node, ast.Raise) or not isinstance(node.exc, ast.Call):
                    continue
                if node.exc.args and isinstance(node.exc.args[0], ast.Constant) \
                        and isinstance(node.exc.args[0].value, str):
                    offenders.append('%s:%d' % (source.name, node.lineno))
        self.assertEqual(offenders, [])
        self.assertIn("code='export_canceled', args=[]",
                      (bridge / 'record_console.py').read_text(encoding='utf-8'))

    def test_recorder_empty_internal_errors_are_typed(self):
        import threading
        rec = object.__new__(asc_record.Recorder)
        rec.lock = threading.Lock()
        rec.error = None
        rec.closing = threading.Event()
        rec.accepted = [0]
        rec.queue = Mock()
        with patch.object(asc_record, 'row', side_effect=RuntimeError()):
            self.assertFalse(rec.offer(0, {'ch': 0}))
        self.assertEqual(rec.error.code, 'record_bad_frame')

        rec.error = None
        rec.queue.get = Mock(side_effect=RuntimeError())
        rec._write()
        self.assertEqual(rec.error.code, 'record_writer_failed')

        rec.closing.set()
        with self.assertRaises(RuntimeError) as caught:
            rec.seal()
        self.assertEqual(caught.exception.args[0].code, 'record_already_stopped')

        rec.closing.clear()
        rec.error = None
        rec.writer = Mock(is_alive=lambda: False)
        with self.assertRaises(RuntimeError) as caught:
            rec.export([0])
        self.assertEqual(caught.exception.args[0].code, 'record_not_sealed')

    def test_empty_driver_error_has_typed_fallback(self):
        from driver_errors import detail_arg, wire
        expected = {'message': 'Driver reported an error without detail',
                    'code': 'driver_error_without_detail', 'args': []}
        for value in (RuntimeError(), RuntimeError(''), '', '   '):
            with self.subTest(value=repr(value)):
                self.assertEqual(wire(value), expected)
        self.assertEqual(detail_arg(RuntimeError()).code,
                         'driver_error_without_detail')
        for detail in ('', '  '):
            with self.subTest(detail=repr(detail)):
                device, failure = probe(detail)
                self.assertEqual(device['code'], 'detection_failed')
                self.assertEqual(device['cause'],
                                 {'code': 'driver_error_without_detail', 'args': []})
                self.assertTrue(device['reason'].strip())
                self.assertEqual(failure['code'], 'cannot_open_channel_without_detail')
                self.assertEqual(failure['args'], ['kvaser', '7'])
                self.assertIn('without detail', failure['message'])

    def test_lone_surrogates_do_not_crash_wire_or_http(self):
        import io
        from driver_errors import Diagnostic, wire
        event = wire(RuntimeError('bad \ud800 detail \ud83d\ude00'))
        self.assertEqual(event['message'], 'bad � detail 😀')
        self.assertEqual(event['code'], 'raw')
        json.dumps(event, ensure_ascii=False).encode('utf-8')
        typed = wire(Diagnostic('unknown_interface', 'Unknown interface: %s', '\ud800'))
        self.assertEqual(typed['args'], ['�'])
        self.assertEqual(typed['message'], 'Unknown interface: �')

        handler = object.__new__(manager.ManagerHandler)
        handler.path = '/api/devices'
        handler.command = 'GET'
        handler.headers = {}
        handler.server = SimpleNamespace(origins=set())
        handler.wfile = io.BytesIO()
        handler.send_response = Mock()
        handler.send_header = Mock()
        handler.end_headers = Mock()
        handler._send(200, {'error': 'x\ud800y', 'channels': ['\udfff']})
        payload = json.loads(handler.wfile.getvalue().decode('utf-8'))
        self.assertEqual(payload, {'error': 'x?y', 'channels': ['?']})
        handler.wfile = io.BytesIO()
        handler._send(200, 'plain \ud800 text')
        self.assertEqual(handler.wfile.getvalue().decode('utf-8'), 'plain ? text')

        status, payload = start_error({'interface': '\ud800'})
        self.assertEqual(status, 400)
        self.assertEqual(payload['args'], ['�'])

    def test_detection_driver_detail_is_bounded_with_marker(self):
        from driver_errors import DETAIL_LIMIT, TRUNCATION_MARK, bounded_detail
        self.assertEqual(bounded_detail('x' * DETAIL_LIMIT), 'x' * DETAIL_LIMIT)
        self.assertEqual(bounded_detail('x' * (DETAIL_LIMIT + 1)),
                         'x' * DETAIL_LIMIT + TRUNCATION_MARK)
        detail = 'not found ' + 'Δ' * 5000
        device, failure = probe(detail)
        for event, field in ((device, 'reason'), (failure, 'message')):
            self.assertLessEqual(len(event['args'][1]),
                                 DETAIL_LIMIT + len(TRUNCATION_MARK))
            self.assertTrue(event['args'][1].endswith(TRUNCATION_MARK))
            self.assertTrue(event[field].endswith(TRUNCATION_MARK))
        self.assertTrue(device['args'][1].startswith('not found Δ'))
        self.assertTrue(failure['args'][1].startswith('kvaser 7: not found Δ'))

        driver = SimpleNamespace(
            detect_available_configs=Mock(side_effect=RuntimeError('x' * 5000)))
        with patch.dict(sys.modules, can=driver), \
                patch.object(manager, 'INTERFACES', [('kvaser', 'Kvaser')]):
            device = manager.detect_devices()['devices'][0]
        self.assertEqual(device['code'], 'detection_failed')
        self.assertLessEqual(len(device['args'][0]),
                             DETAIL_LIMIT + len(TRUNCATION_MARK))
        self.assertTrue(device['args'][0].endswith(TRUNCATION_MARK))

    def _manager_handler(self, path, body=None, mgr=None, allowed=True):
        handler = object.__new__(manager.ManagerHandler)
        handler.headers = {'Host': '127.0.0.1'}
        handler.path = path
        handler.server = SimpleNamespace(
            mgr=mgr or Mock(), demo_only=True,
            server_address=('127.0.0.1', 8766))
        handler._allowed_request = lambda **kw: allowed
        handler._send = Mock()
        handler._body = lambda: body
        return handler

    def _sent(self, handler):
        status, payload = handler._send.call_args.args
        return status, json.loads(json.dumps(payload))

    def test_manager_hardcoded_errors_have_typed_contract(self):
        import threading
        cases = []

        handler = self._manager_handler('/api/ping', allowed=False)
        handler.do_GET()
        cases.append((*self._sent(handler), 403, 'origin_denied',
                      'Untrusted page origin'))

        handler = self._manager_handler('/api/bridge/start', body=None)
        handler.do_POST()
        cases.append((*self._sent(handler), 400, 'invalid_request',
                      'Invalid request'))

        handler = self._manager_handler('/api/nope', body={})
        handler.do_POST()
        cases.append((*self._sent(handler), 404, 'not_found', 'not found'))

        mgr = Mock()
        mgr.stop_client.return_value = None
        handler = self._manager_handler('/api/bridge/stop', body={}, mgr=mgr)
        handler.do_POST()
        cases.append((*self._sent(handler), 403, 'owner_required',
                      'Only the owning page can stop the bridge'))

        mgr = Mock()
        mgr.lock = threading.RLock()
        mgr.status.return_value = {'running': True}
        handler = self._manager_handler(
            '/api/bridge/start', body={'interface': 'demo'}, mgr=mgr)
        handler.do_POST()
        cases.append((*self._sent(handler), 409, 'bridge_busy',
                      'The bridge is in use. Disconnect the original page and retry.'))

        handler = self._manager_handler('/../../etc/passwd')
        handler.server.mgr.record_console = False
        handler._static('/../../etc/passwd')
        cases.append((*self._sent(handler), 403, 'forbidden', 'forbidden'))

        for status, payload, want_status, code, message in cases:
            with self.subTest(code=code):
                self.assertEqual(status, want_status)
                self.assertFalse(payload['ok'])
                self.assertEqual(payload['code'], code)
                self.assertEqual(payload['args'], [])
                self.assertEqual(payload['error'], message)

    def test_manager_success_and_device_reason_contract(self):
        import threading
        mgr = Mock()
        mgr.lock = threading.RLock()
        mgr.status.return_value = {'running': False}
        mgr.start.return_value = (True, '', {'ticket': 't'})
        handler = self._manager_handler(
            '/api/bridge/start', body={'interface': 'demo'}, mgr=mgr)
        handler.do_POST()
        status, payload = self._sent(handler)
        self.assertEqual(status, 200)
        self.assertEqual((payload['error'], payload['code'], payload['args']),
                         ('', None, []))

        demo = manager.detect_devices()['devices'][-1]
        self.assertEqual(demo['id'], 'demo')
        self.assertEqual((demo['reason'], demo['code'], demo['args']),
                         ('', None, []))

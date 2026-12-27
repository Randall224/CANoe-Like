"""Exercise production serializers using only synthetic drivers and local data."""
import asyncio
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridge'))
import can_bridge
import manager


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

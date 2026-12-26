import asyncio
import json
from pathlib import Path
import shutil
import subprocess
import sys
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'dashboard'))
import plugin_api as api


class TestTransport(unittest.TestCase):
    def setUp(self):
        self.app = FastAPI()
        self.app.include_router(api.router)
        self.client = TestClient(self.app, client=('127.0.0.1', 32000))

    def test_denied_without_native_grant(self):
        with patch.object(api, '_send_levels') as start:
            with self.assertRaises(WebSocketDisconnect):
                with self.client.websocket_connect('/spectrum'):
                    self.fail("unexpected connection")
            start.assert_not_called()

    def test_native_grant_is_necessary_but_not_sufficient(self):
        async def granted(scope, receive, send):
            # The real gateway sets connection state, not FastAPI app.state.
            scope.setdefault('state', {})['native_http_principal'] = 'desktop'
            await self.app(scope, receive, send)

        async def fake_capture(ws):
            await ws.send_json({'ready': True})

        with patch.object(api, '_send_levels', side_effect=fake_capture) as start:
            for addr in ('127.0.0.1', '::1'):
                with TestClient(granted, client=(addr, 30000)).websocket_connect('/spectrum') as ws:
                    self.assertEqual(ws.receive_json(), {'ready': True})
            self.assertEqual(start.await_count, 2)
            start.reset_mock()
            for addr, headers in [('192.0.2.1', {}), ('127.0.0.1', {'origin': 'https://example.com'}),
                                  ('::1', {'origin': 'null'})]:
                client = TestClient(granted, client=(addr, 30000))
                with self.subTest(peer=addr, headers=headers):
                    with self.assertRaises(WebSocketDisconnect) as denied:
                        with client.websocket_connect('/spectrum', headers=headers):
                            self.fail("unexpected connection")
                    self.assertEqual(denied.exception.code, 1008)
            start.assert_not_called()

    def test_only_meter_values_pass(self):
        for bad in [[0], [False]*24, [1.1]*24, [-0.1]*24, [float("nan")]*24]:
            with self.assertRaises(ValueError):
                api._frame(json.dumps({'levels': bad}))
        values = [0.5]*24
        self.assertEqual(api._frame(json.dumps({'levels': values, 'other': 'discard'})), {'levels': values})

    def test_disconnect_stops_producer(self):
        async def run():
            ended = asyncio.Event()
            published = asyncio.Event()
            async def stream(ws):
                try:
                    published.set()
                    await asyncio.Future()
                finally:
                    ended.set()
            socket = AsyncMock()
            socket.client.host = '127.0.0.1'
            socket.headers = {}
            socket.state.native_http_principal = True
            socket.receive = published.wait
            with patch.object(api, '_send_levels', stream):
                await asyncio.wait_for(api.spectrum(socket), 2)
            self.assertTrue(ended.is_set())
            socket.close.assert_awaited_once()
        asyncio.run(run())


class TestStream(unittest.IsolatedAsyncioTestCase):
    async def test_silence_then_playback_and_disconnect(self):
        ws, child = AsyncMock(), AsyncMock()
        child.stdout = asyncio.StreamReader()
        child.stdin = None
        child.stdout.feed_data(b'{"ready":true}\n')
        with patch.object(api.sys, 'platform', 'darwin'), patch.object(api, '_build', return_value='helper'), \
                patch.object(api.asyncio, 'create_subprocess_exec', return_value=child):
            task = asyncio.create_task(api._send_levels(ws))
            try:
                await asyncio.sleep(5.3)
                self.assertFalse(task.done())
                ws.send_json.assert_awaited_once_with({'ready': True})
                frame = {'levels': [0.7] * 24}
                child.stdout.feed_data((json.dumps(frame) + '\n').encode())
                await asyncio.sleep(.05)
                ws.send_json.assert_awaited_with(frame)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            child.wait.assert_awaited_once()

    async def test_missing_executable_during_launch_retries_once(self):
        ws, child = AsyncMock(), AsyncMock()
        child.stdin = None
        child.stdout.readline.return_value = b'{"error":"permission"}\n'
        with patch.object(api.sys, 'platform', 'darwin'), patch.object(api, '_build', return_value='helper') as build, \
                patch.object(api.asyncio, 'create_subprocess_exec', side_effect=[FileNotFoundError(), child]):
            await api._send_levels(ws)
        self.assertEqual(build.await_count, 2)
        ws.send_json.assert_awaited_once_with({'error': 'permission'})

    async def test_no_handshake_and_unexpected_eof_fail(self):
        for line in (b'', b'{"ready":true}\n'):
            ws, child = AsyncMock(), AsyncMock()
            child.stdin = None
            child.stdout.readline.side_effect = [line, b'']
            with patch.object(api.sys, 'platform', 'darwin'), patch.object(api, '_build', return_value='helper'), \
                    patch.object(api.asyncio, 'create_subprocess_exec', return_value=child):
                await api._send_levels(ws)
            ws.send_json.assert_awaited_with({'error': 'start'})
            child.wait.assert_awaited_once()


@unittest.skipUnless(sys.platform == 'darwin', 'Core Audio is macOS-only')
class TestSpectrum(unittest.TestCase):
    def test_rebuild_after_temp_cleanup(self):
        old = asyncio.run(api._build())
        shutil.rmtree(old.parent)
        new = asyncio.run(api._build())
        self.assertNotEqual(old, new)
        self.assertTrue(new.is_file())
        self.assertEqual(new, asyncio.run(api._build()))

    def test_idle_reset_only_after_thirty_seconds_without_signal(self):
        binary = asyncio.run(api._build())
        result = subprocess.check_output([str(binary), '--idle-self-test'])
        self.assertEqual(json.loads(result), {
            'waiting': False, 'quiet': True, 'before': False, 'after': True, 'rearmed': False
        })

    def test_tones_without_capture(self):
        binary = asyncio.run(api._build())
        rows = [json.loads(line) for line in subprocess.check_output([str(binary), '--self-test']).splitlines()]
        self.assertEqual(rows[0]['levels'], [0]*24)
        for row, expected, peak in zip(rows[1:], [1,6,10,12,16,19,21],
                                       [.611,.613,.618,.618,.628,.618,.630], strict=True):
            values = row['levels']
            self.assertEqual(values.index(max(values)), expected)
            self.assertAlmostEqual(max(values), peak, delta=.001)

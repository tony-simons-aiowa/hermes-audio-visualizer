import asyncio
import json
from pathlib import Path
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

    def test_remote_and_browser_denied_even_with_state(self):
        self.app.state.native_http_principal = True
        for addr, headers in [('192.0.2.1', {}), ('127.0.0.1', {'origin': 'https://example.com'})]:
            client = TestClient(self.app, client=(addr, 30000))
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect('/spectrum', headers=headers):
                    self.fail("unexpected connection")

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


@unittest.skipUnless(sys.platform == 'darwin', 'Core Audio is macOS-only')
class TestSpectrum(unittest.TestCase):
    def test_tones_without_capture(self):
        binary = asyncio.run(api._build())
        rows = [json.loads(line) for line in subprocess.check_output([str(binary), '--self-test']).splitlines()]
        self.assertEqual(rows[0]['levels'], [0]*24)
        for row, expected, peak in zip(rows[1:], [1,6,10,12,16,19,21],
                                       [.611,.613,.618,.618,.628,.618,.630], strict=True):
            values = row['levels']
            self.assertEqual(values.index(max(values)), expected)
            self.assertAlmostEqual(max(values), peak, delta=.001)

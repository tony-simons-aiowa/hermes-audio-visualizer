"""Local, native Desktop only. No REST capture endpoint and no audio transport."""
import asyncio
import contextlib
import json
import math
import os
from pathlib import Path
import sys
import tempfile

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

router = APIRouter()
_build_lock = asyncio.Lock()
_build_dir = None


async def _stop(child):
    if child.stdin:
        child.stdin.close()
    try:
        await asyncio.wait_for(child.wait(), 0.5)
    except asyncio.TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            child.kill()
        await child.wait()


async def _build():
    """Compile the reviewed source once per gateway, inside a private folder."""
    global _build_dir
    async with _build_lock:
        if _build_dir is not None:
            cached = Path(_build_dir.name) / "Spectrum"
            if cached.is_file() and not cached.is_symlink() and os.access(cached, os.X_OK):
                return cached
            _build_dir.cleanup()
            _build_dir = None
        directory = tempfile.TemporaryDirectory(prefix="hermes-audio-")
        source = Path(__file__).resolve().with_name("Spectrum.swift")
        target = Path(directory.name) / "Spectrum"
        try:
            compiler = await asyncio.create_subprocess_exec(
                "/usr/bin/swiftc", "-O", str(source), "-o", str(target),
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL, cwd=directory.name,
            )
            try:
                if await asyncio.wait_for(compiler.wait(), 75) != 0:
                    raise OSError("swiftc")
            finally:
                await _stop(compiler)
        except BaseException:
            directory.cleanup()
            raise
        _build_dir = directory
        return target


def _frame(line):
    packet = json.loads(line)
    if not isinstance(packet, dict):
        raise ValueError("Expected an object")
    if packet.get("ready") is True:
        return {"ready": True}
    if packet.get("error") in ("permission", "unsupported", "device", "format", "start"):
        return {"error": packet["error"]}
    values = packet.get("levels")
    if isinstance(values, list) and len(values) == 24 and all(
        type(v) in (float, int) and math.isfinite(v) and 0 <= v <= 1 for v in values
    ):
        return {"levels": values}
    raise ValueError("Invalid frame")


async def _send_levels(ws):
    if sys.platform != "darwin":
        await ws.send_json({"error": "unsupported"})
        return
    for attempt in range(2):
        try:
            binary = await _build()
        except (OSError, asyncio.TimeoutError):
            await ws.send_json({"error": "compiler"})
            return
        try:
            capture = await asyncio.create_subprocess_exec(
                str(binary), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, limit=8192,
            )
            break
        except OSError as exc:
            if isinstance(exc, FileNotFoundError) and attempt == 0:
                continue  # Temporary cleanup between checking the cache and exec.
            await ws.send_json({"error": "start"})
            return
    try:
        ready = False
        while True:
            # Tap auto-start can wait indefinitely for playback. After the
            # handshake, EOF or the socket reader ends the wait, never silence.
            read = capture.stdout.readline()
            line = await read if ready else await asyncio.wait_for(read, 60)
            if not line:
                raise ValueError("Capture stopped")
            frame = _frame(line)
            await ws.send_json(frame)
            if "error" in frame:
                break
            ready = True
    except (ValueError, asyncio.TimeoutError):
        await ws.send_json({"error": "start"})
    finally:
        await _stop(capture)


@router.websocket("/spectrum")
async def spectrum(ws: WebSocket):
    # The gateway stamps this state after redeeming a native Desktop grant.
    # Never read credentials. Browser, forwarded and ordinary remote sockets
    # cannot opt this machine into capture.
    if (not ws.client or ws.client.host not in {"127.0.0.1", "::1"}
            or "origin" in ws.headers
            or not getattr(ws.state, "native_http_principal", None)):
        await ws.close(code=1008)
        return
    await ws.accept()
    reader = asyncio.create_task(ws.receive())
    producer = asyncio.create_task(_send_levels(ws))
    try:
        done, _ = await asyncio.wait({reader, producer}, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, OSError):
        pass
    finally:
        for task in (reader, producer):
            task.cancel()
        await asyncio.gather(reader, producer, return_exceptions=True)
        with contextlib.suppress(RuntimeError, WebSocketDisconnect, OSError):
            await ws.close()

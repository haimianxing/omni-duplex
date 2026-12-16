"""鉴权、单租约和断线清理代理，供浏览器体验 Qwen3-Omni Duplex。"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path

import websockets
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse

UPSTREAM = os.environ["OMNI_UPSTREAM_WS"]
TOKEN = os.environ["OMNI_SERVICE_TOKEN"]
HTML_PATH = Path(__file__).with_name("web") / "realtime.html"
app = FastAPI(title="Qwen3 Omni Realtime Experience")
_active_lock = asyncio.Lock()
_active_upstream = None


async def _close_upstream(ws) -> None:
    if ws is None:
        return
    try:
        await ws.send('{"type":"session.close"}')
        await asyncio.sleep(0.15)
    except Exception:
        pass
    try:
        await ws.close(code=1000, reason="proxy cleanup")
    except Exception:
        pass


async def _evict_active() -> None:
    global _active_upstream
    async with _active_lock:
        old = _active_upstream
        _active_upstream = None
    await _close_upstream(old)


@app.get("/")
async def index() -> HTMLResponse:
    return HTMLResponse(HTML_PATH.read_text(encoding="utf-8"), headers={"Cache-Control": "no-store"})


@app.get("/healthz")
async def healthz() -> dict[str, bool]:
    return {"ok": True, "active_session": _active_upstream is not None}


@app.websocket("/ws")
async def bridge(client: WebSocket) -> None:
    global _active_upstream
    await client.accept()
    # EAS 当前为单实例单 Duplex 槽位，新连接先回收旧连接。
    await _evict_active()
    upstream = None
    try:
        upstream = await websockets.connect(
            UPSTREAM,
            additional_headers={"Authorization": f"Bearer {TOKEN}"},
            max_size=64 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
        )
        async with _active_lock:
            _active_upstream = upstream

        async def client_to_upstream() -> None:
            while True:
                # 浏览器失联后 120 秒自动释放远端会话租约。
                raw = await asyncio.wait_for(client.receive_text(), timeout=120)
                await upstream.send(raw)

        async def upstream_to_client() -> None:
            while True:
                message = await upstream.recv()
                if isinstance(message, bytes):
                    await client.send_bytes(message)
                else:
                    await client.send_text(message)

        tasks = [asyncio.create_task(client_to_upstream()), asyncio.create_task(upstream_to_client())]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            error = task.exception()
            if error and not isinstance(error, (WebSocketDisconnect, websockets.ConnectionClosed, asyncio.TimeoutError)):
                raise error
    except (WebSocketDisconnect, websockets.ConnectionClosed, asyncio.CancelledError, asyncio.TimeoutError):
        pass
    except Exception as error:
        try:
            await client.send_json({"type": "proxy_error", "message": str(error)[:500]})
        except Exception:
            pass
    finally:
        async with _active_lock:
            if _active_upstream is upstream:
                _active_upstream = None
        await _close_upstream(upstream)
        try:
            await client.close()
        except Exception:
            pass

"""鉴权、单租约和断线清理代理，供浏览器体验 Qwen3-Omni Duplex。"""
from __future__ import annotations

import asyncio
import json
import os
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import websockets
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, Response

from .transcription import create_observer, prewarm

UPSTREAM = os.getenv("OMNI_UPSTREAM_WS", "").strip()
TOKEN = os.getenv("OMNI_SERVICE_TOKEN", "")
HTML_PATH = Path(__file__).with_name("web") / "realtime.html"
DEMO_DIR = Path(__file__).resolve().parents[1] / "docs" / "media"


@asynccontextmanager
async def lifespan(app: FastAPI):
    warmup = asyncio.create_task(prewarm())
    try:
        yield
    finally:
        warmup.cancel()
        await asyncio.gather(warmup, return_exceptions=True)


app = FastAPI(title="Qwen3 Omni Realtime Experience", lifespan=lifespan)
_active_lock = asyncio.Lock()
_active_upstream = None


async def _close_upstream(ws) -> None:
    # 先结束模型会话，再关闭传输层。上游失联时也要及时释放槽位锁。
    with suppress(websockets.ConnectionClosed, OSError, TimeoutError):
        async with asyncio.timeout(1):
            await ws.send('{"type":"session.close"}')
            await asyncio.sleep(0.15)
    with suppress(websockets.ConnectionClosed, OSError, TimeoutError):
        await ws.close(code=1000, reason="proxy cleanup")


async def _connect_exclusive():
    global _active_upstream
    # 关闭旧连接和握手必须串行，否则快速刷新会同时抢占单个模型槽位。
    async with _active_lock:
        if _active_upstream is not None:
            previous, _active_upstream = _active_upstream, None
            await _close_upstream(previous)
        _active_upstream = await websockets.connect(
            UPSTREAM,
            additional_headers={"Authorization": f"Bearer {TOKEN}"} if TOKEN else None,
            max_size=64 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
            close_timeout=3,
        )
        return _active_upstream


@app.get("/")
async def index() -> HTMLResponse:
    return HTMLResponse(HTML_PATH.read_text(encoding="utf-8"), headers={"Cache-Control": "no-store"})


@app.get("/healthz")
async def healthz() -> dict[str, bool]:
    return {"ok": True, "active_session": _active_upstream is not None}


@app.get("/demo/{name}")
async def demo_media(name: str) -> Response:
    # 录屏复用仓库中的发布素材。FileResponse 支持浏览器分段读取和拖动进度条。
    allowed = {"walkthrough.mp4", "walkthrough.zh.vtt", "checkout-incident.png", "preview.png"}
    if name not in allowed or not (DEMO_DIR / name).is_file():
        return Response(status_code=404)
    media_type = "text/vtt" if name.endswith(".vtt") else None
    return FileResponse(DEMO_DIR / name, media_type=media_type, headers={"Cache-Control": "no-cache"})


@app.get("/{asset}")
async def browser_asset(asset: str) -> Response:
    # 只发布对话页依赖的资源，避免把目录里的实验页面或临时文件暴露出去。
    if asset not in {"realtime.js", "workspace.css", "workspace.js", "attachments.js", "markdown.js"}:
        return Response(status_code=404)
    return Response(
        HTML_PATH.with_name(asset).read_bytes(),
        media_type="text/css" if asset.endswith(".css") else "text/javascript",
        headers={"Cache-Control": "no-store"},
    )


def _is_session_close(raw: str) -> bool:
    # 大块 PCM 帧直接转发，只有候选控制消息需要解析。
    if "session.close" not in raw:
        return False
    try:
        event = json.loads(raw)
    except ValueError:
        return False
    return isinstance(event, dict) and event.get("type") == "session.close"


async def _relay(client: WebSocket, upstream) -> None:
    write_lock = asyncio.Lock()

    async def send_transcript(event: dict) -> None:
        async with write_lock:
            if _active_upstream is upstream:
                await client.send_json(event)

    observer = create_observer(send_transcript)

    async def client_to_upstream() -> None:
        while True:
            raw = await asyncio.wait_for(client.receive_text(), timeout=120)
            # 浏览器主动关闭、掉线和新页面替换都走同一个关闭路径。
            if _active_upstream is not upstream or _is_session_close(raw):
                return
            await upstream.send(raw)
            if observer is not None:
                observer.observe_client(raw)

    async def upstream_to_client() -> None:
        while True:
            message = await upstream.recv()
            async with write_lock:
                if _active_upstream is not upstream:
                    return
                if isinstance(message, bytes):
                    await client.send_bytes(message)
                else:
                    await client.send_text(message)
            if observer is not None:
                observer.observe_upstream(message)

    tasks = [asyncio.create_task(client_to_upstream()), asyncio.create_task(upstream_to_client())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        # ASGI 请求被服务器取消时同样要回收双向转发任务。
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if observer is not None:
            await observer.aclose()


@app.websocket("/ws")
async def bridge(client: WebSocket) -> None:
    global _active_upstream
    # 在申请唯一的会话槽位前校验浏览器来源，避免其他网页抢占本地通话。
    origin = client.headers.get("origin")
    if origin is not None:
        scheme = "https" if client.scope.get("scheme") == "wss" else "http"
        if origin != f"{scheme}://{client.headers.get('host')}":
            await client.close(code=1008)
            return
    await client.accept()
    upstream = None
    try:
        # 回放和静态页面可独立使用，只有实时连接需要模型地址。
        if not UPSTREAM:
            await client.send_json({
                "type": "proxy_error",
                "message": "当前仅可播放演示。请配置 OMNI_UPSTREAM_WS 后重启代理，再连接模型。",
            })
            return
        upstream = await _connect_exclusive()
        await _relay(client, upstream)
    except (WebSocketDisconnect, websockets.ConnectionClosedOK):
        pass
    except Exception as error:
        # 原始异常可能包含完整 URL 或鉴权头，只返回安全的分类信息。
        if isinstance(error, TimeoutError) and upstream is not None:
            message = "会话长时间没有输入，请重新连接。"
        elif upstream is None:
            message = "无法连接语音服务，请检查服务状态和鉴权配置。"
        else:
            message = "语音连接中断，请重新连接。"
        with suppress(WebSocketDisconnect, RuntimeError, OSError):
            await client.send_json({"type": "proxy_error", "message": message})
    finally:
        async with _active_lock:
            if upstream is not None and _active_upstream is upstream:
                _active_upstream = None
                await _close_upstream(upstream)
        with suppress(WebSocketDisconnect, RuntimeError, OSError):
            await client.close()

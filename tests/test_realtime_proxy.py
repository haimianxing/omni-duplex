"""Exercise the ASGI proxy against a local, single-slot Realtime peer."""
import asyncio
import base64
import importlib
import json
import os
import socket
import subprocess
import sys
from contextlib import AsyncExitStack

import httpx
import pytest
import uvicorn
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

TOKEN = "fake-credential-for-local-test"


def test_demo_can_start_without_model_configuration():
    env = os.environ.copy()
    env.pop("OMNI_UPSTREAM_WS", None)
    env.pop("OMNI_SERVICE_TOKEN", None)
    result = subprocess.run(
        [sys.executable, "-c", "from omni_duplex.realtime_proxy import app"],
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr


@pytest.fixture
def proxy(monkeypatch):
    monkeypatch.delenv("OMNI_LOCAL_ASR_MODEL", raising=False)
    monkeypatch.setenv("OMNI_SERVICE_TOKEN", TOKEN)
    monkeypatch.setenv("OMNI_UPSTREAM_WS", "ws://127.0.0.1:1")
    module = importlib.import_module("omni_duplex.realtime_proxy")
    monkeypatch.setattr(module, "TOKEN", TOKEN)
    monkeypatch.setattr(module, "_active_lock", asyncio.Lock())
    return module


@pytest.fixture
async def endpoint(proxy, monkeypatch):
    sessions = []
    active = set()
    concurrent = []

    async def upstream(ws):
        assert ws.request.headers["Authorization"] == f"Bearer {TOKEN}"
        current = len(sessions)
        messages = []
        sessions.append(messages)
        active.add(current)
        concurrent.append(len(active))
        try:
            await ws.send(json.dumps({"type": "session.created", "number": current}))
            async for frame in ws:
                event = json.loads(frame)
                messages.append(event["type"])
                if event["type"] == "input_audio_buffer.append":
                    await ws.send(json.dumps({"type": "response.output_audio.delta", "delta": event["audio"]}))
                    await ws.send(base64.b64decode(event["audio"]))
        finally:
            active.remove(current)

    async with serve(upstream, "127.0.0.1", 0) as remote:
        port = remote.sockets[0].getsockname()[1]
        monkeypatch.setattr(proxy, "UPSTREAM", f"ws://127.0.0.1:{port}/v1/realtime")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            local_port = listener.getsockname()[1]
            config = uvicorn.Config(proxy.app, lifespan="off", log_config=None, access_log=False)
            server = uvicorn.Server(config)
            task = asyncio.create_task(server.serve(sockets=[listener]))
            try:
                async with asyncio.timeout(5):
                    while not server.started:
                        if task.done():
                            task.result()
                        await asyncio.sleep(0.01)
                yield f"ws://127.0.0.1:{local_port}/ws", sessions, active, concurrent
            finally:
                server.should_exit = True
                await asyncio.wait_for(task, 5)


@pytest.mark.parametrize("send_close", [True, False])
async def test_audio_round_trip_and_single_release(endpoint, proxy, send_close):
    url, sessions, active, _ = endpoint
    pcm = b"\x10\x00\xf1\xff" * 160
    audio = base64.b64encode(pcm).decode()
    async with connect(url) as browser:
        assert json.loads(await asyncio.wait_for(browser.recv(), 3))["type"] == "session.created"
        assert (await proxy.healthz())["active_session"]
        await browser.send(json.dumps({"type": "input_audio_buffer.append", "audio": audio}))
        assert json.loads(await asyncio.wait_for(browser.recv(), 3)) == {"type": "response.output_audio.delta", "delta": audio}
        assert await asyncio.wait_for(browser.recv(), 3) == pcm
        if send_close:
            await browser.send(json.dumps({"type": "session.close"}))
    async with asyncio.timeout(3):
        while active:
            await asyncio.sleep(0.01)
    assert sessions == [["input_audio_buffer.append", "session.close"]]
    assert not (await proxy.healthz())["active_session"]


async def test_three_rapid_connections_share_one_slot(endpoint):
    url, sessions, active, concurrent = endpoint
    async with AsyncExitStack() as stack:
        first = await stack.enter_async_context(connect(url))
        await asyncio.wait_for(first.recv(), 3)
        second = await stack.enter_async_context(connect(url))
        third = await stack.enter_async_context(connect(url))
        # The intermediate browser may be evicted before receiving its greeting.
        greeting = json.loads(await asyncio.wait_for(third.recv(), 3))
        assert greeting == {"type": "session.created", "number": 2}
        assert max(concurrent) == 1
        await asyncio.wait_for(asyncio.gather(first.wait_closed(), second.wait_closed()), 3)
        await third.send(json.dumps({"type": "input_audio_buffer.append", "audio": "AQI="}))
        assert json.loads(await asyncio.wait_for(third.recv(), 3))["delta"] == "AQI="
    async with asyncio.timeout(3):
        while active:
            await asyncio.sleep(0.01)
    assert [events.count("session.close") for events in sessions] == [1, 1, 1]


async def test_handshake_error_does_not_expose_credentials(endpoint, proxy, monkeypatch):
    async def fail(*args, **kwargs):
        raise ValueError(f"invalid URL wss://host.invalid/?token={TOKEN}")

    monkeypatch.setattr(proxy.websockets, "connect", fail)
    async with connect(endpoint[0]) as browser:
        frame = await asyncio.wait_for(browser.recv(), 3)
        assert json.loads(frame)["type"] == "proxy_error"
        assert TOKEN not in frame
        assert "host.invalid" not in frame


async def test_demo_only_mode_reports_missing_upstream_without_connecting(endpoint, proxy, monkeypatch):
    monkeypatch.setattr(proxy, "UPSTREAM", "")

    async def unexpected_connect(*args, **kwargs):
        pytest.fail("A demo-only instance should not attempt an upstream connection")

    monkeypatch.setattr(proxy.websockets, "connect", unexpected_connect)
    async with connect(endpoint[0]) as browser:
        event = json.loads(await asyncio.wait_for(browser.recv(), 3))
        assert event["type"] == "proxy_error"
        assert "OMNI_UPSTREAM_WS" in event["message"]
        await asyncio.wait_for(browser.wait_closed(), 3)
    assert not (await proxy.healthz())["active_session"]


async def test_asgi_cancellation_drains_receive_task(proxy, monkeypatch):
    waiting = asyncio.Event()
    finished = asyncio.Event()

    async def upstream(ws):
        await ws.wait_closed()

    async def receive():
        if not waiting.is_set():
            waiting.set()
            return {"type": "websocket.connect"}
        try:
            await asyncio.Event().wait()
        finally:
            finished.set()

    async def send(message):
        pass

    scope = {"type": "websocket", "path": "/ws", "headers": [], "query_string": b""}
    async with serve(upstream, "127.0.0.1", 0) as remote:
        monkeypatch.setattr(proxy, "UPSTREAM", f"ws://127.0.0.1:{remote.sockets[0].getsockname()[1]}")
        task = asyncio.create_task(proxy.app(scope, receive, send))
        async with asyncio.timeout(3):
            while not (await proxy.healthz())["active_session"]:
                await asyncio.sleep(0.01)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            assert finished.is_set(), "ASGI receive is still waiting after the connection ended"


async def test_browser_assets_are_fresh_and_contain_no_credentials(proxy, monkeypatch, tmp_path):
    page = tmp_path / "realtime.html"
    page.write_text('<script src="/realtime.js"></script>')
    page.with_suffix(".js").write_text("void 0;")
    monkeypatch.setattr(proxy, "HTML_PATH", page)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=proxy.app), base_url="http://test") as client:
        for route, mime in (("/", "text/html"), ("/realtime.js", "text/javascript")):
            response = await client.get(route)
            assert response.status_code == 200
            assert response.headers["content-type"].startswith(mime)
            assert response.headers["cache-control"] == "no-store"
            assert TOKEN not in response.text


async def test_optional_transcription_is_scoped_to_browser(endpoint, proxy, monkeypatch):
    observed = []
    finished = asyncio.Event()

    class Observer:
        def __init__(self, send_json):
            self.send_json = send_json
            self.reply = None

        def observe_client(self, raw):
            observed.append(json.loads(raw)["type"])

        def observe_upstream(self, frame):
            if isinstance(frame, str):
                observed.append(json.loads(frame)["type"])
            else:
                self.reply = asyncio.create_task(self.send_json({"type": "test.transcript"}))

        async def aclose(self):
            if self.reply:
                await self.reply
            finished.set()

    monkeypatch.setattr(proxy, "create_observer", Observer, raising=False)
    async with connect(endpoint[0]) as browser:
        assert json.loads(await asyncio.wait_for(browser.recv(), 3))["type"] == "session.created"
        await browser.send(json.dumps({"type": "input_audio_buffer.append", "audio": "AQI="}))
        assert json.loads(await asyncio.wait_for(browser.recv(), 3))["delta"] == "AQI="
        assert await asyncio.wait_for(browser.recv(), 3) == b"\x01\x02"
        assert json.loads(await asyncio.wait_for(browser.recv(), 3)) == {"type": "test.transcript"}
    await asyncio.wait_for(finished.wait(), 3)
    assert observed == ["session.created", "input_audio_buffer.append", "response.output_audio.delta"]


async def test_asr_preloads_off_loop_without_blocking_startup(proxy, monkeypatch):
    import threading
    from omni_duplex import transcription

    started = threading.Event()
    release = threading.Event()
    loop_thread = threading.get_ident()

    def load(name):
        assert name == "test-local" and threading.get_ident() != loop_thread
        started.set()
        release.wait(timeout=2)

    monkeypatch.setenv("OMNI_LOCAL_ASR_MODEL", "test-local")
    monkeypatch.setattr(transcription, "_load_model", load)
    try:
        async with proxy.app.router.lifespan_context(proxy.app):
            assert await asyncio.to_thread(started.wait, 0.5)
            assert (await proxy.healthz())["ok"]
    finally:
        release.set()


async def test_foreign_page_cannot_replace_a_local_call(endpoint):
    from websockets.exceptions import InvalidStatus

    url, sessions, _, _ = endpoint
    origin = url.replace("ws://", "http://").removesuffix("/ws")
    async with connect(url, origin=origin) as current:
        await asyncio.wait_for(current.recv(), 3)
        with pytest.raises(InvalidStatus) as rejected:
            async with connect(url, origin="https://unrelated.example"):
                pass
        assert rejected.value.response.status_code == 403
        assert len(sessions) == 1
        assert current.close_code is None


@pytest.mark.parametrize("asset", ["workspace.css", "workspace.js", "attachments.js", "markdown.js"])
async def test_chat_ui_only_serves_public_assets(proxy, monkeypatch, tmp_path, asset):
    monkeypatch.setattr(proxy, "HTML_PATH", tmp_path / "realtime.html")
    (tmp_path / asset).write_text("/* public */")
    (tmp_path / "private.js").write_text("not public")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=proxy.app), base_url="http://test") as client:
        r = await client.get("/" + asset)
        assert r.status_code == 200 and r.text == "/* public */"
        assert r.headers["cache-control"] == "no-store"
        assert r.headers["content-type"].startswith("text/css" if asset.endswith("css") else "text/javascript")
        assert (await client.get("/private.js")).status_code == 404


async def test_demo_serves_only_bundled_media_and_honors_video_range(proxy, monkeypatch, tmp_path):
    monkeypatch.setattr(proxy, "DEMO_DIR", tmp_path, raising=False)
    (tmp_path / "walkthrough.mp4").write_bytes(b"0123456789")
    (tmp_path / "checkout-incident.png").write_bytes(b"fixture")
    (tmp_path / "walkthrough.zh.vtt").write_text("WEBVTT\n")
    (tmp_path / "private.wav").write_bytes(b"must not be served")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=proxy.app), base_url="http://test") as client:
        clip = await client.get("/demo/walkthrough.mp4", headers={"Range": "bytes=2-5"})
        assert clip.status_code == 206
        assert clip.headers["content-type"] == "video/mp4" and clip.content == b"2345"
        assert (await client.get("/demo/checkout-incident.png")).headers["content-type"] == "image/png"
        assert (await client.get("/demo/walkthrough.zh.vtt")).headers["content-type"].startswith("text/vtt")
        assert (await client.get("/demo/private.wav")).status_code == 404
        assert (await client.get("/demo/%2e%2e/realtime_proxy.py")).status_code == 404

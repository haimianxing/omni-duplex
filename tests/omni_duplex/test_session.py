import asyncio

import pytest

from src.omni_duplex_gateway.config import OmniSettings
from src.omni_duplex_gateway.session import OmniSession


class FakeOmniClient:
    def __init__(self):
        self.events = []
        self.started = asyncio.Event()
        self.cancelled = False

    async def stream_event(self, event):
        self.events.append(event)
        self.started.set()
        try:
            await asyncio.sleep(60)
            yield {"type": "text", "text": "never"}
        except asyncio.CancelledError:
            self.cancelled = True
            raise


@pytest.mark.asyncio
async def test_interrupt_cancels_active_upstream_turn():
    client = FakeOmniClient()
    session = OmniSession(client=client, session_id="voice-1")

    await session.handle_event(
        {"type": "turn_commit", "turn_id": "turn-1", "text": "开始"}
    )
    await asyncio.wait_for(client.started.wait(), timeout=1)

    await session.handle_event({"type": "interrupt", "turn_id": "turn-1"})
    await asyncio.sleep(0)

    assert client.cancelled is True
    status = await session.output_queue.get()
    assert status["type"] == "gateway_status"
    assert status["status"] == "interrupted"

    await session.close()


@pytest.mark.asyncio
async def test_audio_chunks_are_buffered_until_turn_commit():
    class InstantClient:
        def __init__(self):
            self.events = []

        async def stream_event(self, event):
            self.events.append(event)
            yield {"type": "text", "text": "ok"}

    client = InstantClient()
    session = OmniSession(client=client, session_id="voice-2")

    await session.handle_event({"type": "audio_chunk", "audio": "a"})
    await session.handle_event({"type": "audio_chunk", "audio": "b"})
    await session.handle_event({"type": "turn_commit", "turn_id": "turn-2"})
    await asyncio.sleep(0)

    assert client.events[0]["audio_chunks"] == ["a", "b"]
    assert (await session.output_queue.get())["text"] == "ok"
    await session.close()


@pytest.mark.asyncio
async def test_business_bridge_failure_does_not_hide_omni_response():
    class InstantClient:
        async def stream_event(self, event):
            yield {"type": "text", "text": "omni-ok"}

    class BrokenBusinessClient:
        async def commit_turn(self, **kwargs):
            raise ConnectionError("business offline")

        async def close(self):
            return None

    session = OmniSession(
        client=InstantClient(),
        session_id="voice-3",
        settings=OmniSettings(
            service_url="http://example.invalid",
            service_token="",
            business_chat_url="",
            forward_business_turns=True,
        ),
        business_client=BrokenBusinessClient(),
    )
    await session.handle_event(
        {"type": "turn_commit", "turn_id": "turn-3", "text": "业务请求"}
    )
    await asyncio.sleep(0)
    events = [await session.output_queue.get() for _ in range(3)]
    assert any(event.get("text") == "omni-ok" for event in events)
    assert any(event.get("type") == "business_error" for event in events)
    assert any(event.get("status") == "turn_done" for event in events)
    await session.close()


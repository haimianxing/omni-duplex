import json
import base64

from src.omni_duplex_gateway.protocol import (
    build_upstream_payload,
    parse_sse_line,
    normalize_upstream_body,
)


def test_build_upstream_payload_preserves_raw_payload_and_adds_session_metadata():
    event = {
        "type": "turn_commit",
        "session_id": "voice-1",
        "turn_id": "turn-1",
        "payload": {"messages": [{"role": "user", "content": "你好"}]},
    }

    payload = build_upstream_payload(event, session_id="voice-1")

    assert payload["messages"][0]["content"] == "你好"
    assert payload["session_id"] == "voice-1"
    assert payload["event_type"] == "turn_commit"
    assert payload["stream"] is True
    assert payload["messages"] == [{"role": "user", "content": "你好"}]


def test_parse_sse_line_handles_json_and_done_marker():
    assert parse_sse_line("data: {\"type\": \"audio\", \"data\": \"abc\"}") == {
        "type": "audio",
        "data": "abc",
    }
    assert parse_sse_line("data: [DONE]") is None
    assert parse_sse_line(": keep-alive") is None


def test_normalize_upstream_body_supports_json_and_plain_text():
    assert normalize_upstream_body(b'{"type":"text","text":"hi"}') == [
        {"type": "text", "text": "hi"}
    ]
    assert normalize_upstream_body(b"hello") == [{"type": "text", "text": "hello"}]


def test_build_upstream_payload_converts_audio_chunks_to_openai_media_content():
    first = base64.b64encode(b"wav-").decode()
    second = base64.b64encode(b"data").decode()
    payload = build_upstream_payload(
        {
            "type": "turn_commit",
            "text": "听到了吗",
            "audio_chunks": [first, second],
        },
        session_id="voice-2",
    )
    content = payload["messages"][0]["content"]
    assert content[0]["type"] == "audio_url"
    assert base64.b64decode(content[0]["audio_url"]["url"].split(",", 1)[1]) == b"wav-data"


def test_build_upstream_payload_wraps_browser_pcm_as_wav():
    raw = base64.b64encode(b"\x00\x00\x01\x00").decode()
    payload = build_upstream_payload(
        {
            "type": "turn_commit",
            "audio_chunks": [raw],
            "audio_mime": "audio/pcm",
            "sample_rate": 16000,
        },
        session_id="voice-pcm",
    )
    url = payload["messages"][0]["content"][0]["audio_url"]["url"]
    decoded = base64.b64decode(url.split(",", 1)[1])
    assert decoded[:4] == b"RIFF"
    assert decoded[12:16] == b"fmt "
    assert decoded[-4:] == b"\x00\x00\x01\x00"


def test_build_upstream_payload_keeps_audio_only_turn_without_text():
    raw = base64.b64encode(b"\x00\x00" * 160).decode()
    payload = build_upstream_payload(
        {
            "type": "turn_commit",
            "audio_chunks": [raw],
            "audio_mime": "audio/pcm",
            "sample_rate": 16000,
        },
        session_id="voice-audio-only",
    )
    message = payload["messages"][0]
    assert message["role"] == "user"
    assert message["content"][0]["type"] == "audio_url"


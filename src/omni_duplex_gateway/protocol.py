"""Protocol helpers shared by the HTTP adapter and WebSocket gateway."""

from __future__ import annotations

import json
import base64
import struct
from typing import Any


def build_upstream_payload(event: dict[str, Any], *, session_id: str) -> dict[str, Any]:
    """Build a permissive EAS payload while preserving provider-specific fields.

    The EAS endpoint is still starting and its exact request schema is not fixed in
    this repository. Clients may therefore provide a raw ``payload`` object; the
    gateway only adds session and event metadata when absent.
    """

    raw = event.get("payload")
    payload = dict(raw) if isinstance(raw, dict) else {
        key: value
        for key, value in event.items()
        if key not in {"payload", "type"}
    }
    payload.setdefault("session_id", session_id)
    payload.setdefault("event_type", event.get("type", "turn_commit"))
    payload.setdefault("stream", True)
    if "messages" not in payload and (
        str(event.get("text", "")).strip()
        or event.get("audio_chunks")
        or event.get("video_frames")
    ):
        content: list[dict[str, Any]] = []
        audio_chunks = event.get("audio_chunks") or []
        if audio_chunks:
            try:
                audio_bytes = b"".join(base64.b64decode(str(chunk)) for chunk in audio_chunks)
                audio_mime = str(event.get("audio_mime", "audio/wav"))
                if audio_mime in {"audio/pcm", "audio/L16", "audio/raw"}:
                    audio_bytes = _pcm16_wav(audio_bytes, sample_rate=int(event.get("sample_rate", 16000)))
                    audio_mime = "audio/wav"
                encoded_audio = base64.b64encode(audio_bytes).decode("ascii")
                content.append(
                    {
                        "type": "audio_url",
                        "audio_url": {
                            "url": f"data:{audio_mime};base64,{encoded_audio}"
                        },
                    }
                )
            except (ValueError, TypeError):
                # Keep provider-specific raw chunks in the payload when the
                # client sends URL-safe or non-base64 audio fragments.
                pass
        video_frames = event.get("video_frames") or []
        if video_frames:
            content.append(
                {
                    "type": "image_url",
                    "image_url": {
                        "url": f"data:{event.get('video_mime', 'image/jpeg')};base64,{video_frames[-1]}"
                    },
                }
            )
        text = str(event.get("text", "")).strip()
        if text:
            content.append({"type": "text", "text": text})
        payload["messages"] = [{"role": "user", "content": content}]
    return payload


def _pcm16_wav(raw_pcm: bytes, *, sample_rate: int) -> bytes:
    """Wrap mono 16-bit PCM from the browser in a valid WAV container."""

    channels = 1
    bits = 16
    byte_rate = sample_rate * channels * bits // 8
    block_align = channels * bits // 8
    header = b"RIFF" + struct.pack("<I", 36 + len(raw_pcm)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, channels, sample_rate, byte_rate, block_align, bits)
    header += b"data" + struct.pack("<I", len(raw_pcm))
    return header + raw_pcm


def parse_sse_line(line: str) -> dict[str, Any] | None:
    """Parse one SSE line, ignoring comments, blank lines and ``[DONE]``."""

    if not line.startswith("data:"):
        return None
    raw = line[5:].strip()
    if not raw or raw == "[DONE]":
        return None
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {"type": "text", "text": raw}
    return value if isinstance(value, dict) else {"type": "data", "data": value}


def normalize_upstream_body(body: bytes) -> list[dict[str, Any]]:
    """Normalize a completed JSON or text response into gateway events."""

    text = body.decode("utf-8", errors="replace")
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        return [{"type": "text", "text": text}]
    if isinstance(value, list):
        return [item if isinstance(item, dict) else {"type": "data", "data": item} for item in value]
    return [value if isinstance(value, dict) else {"type": "data", "data": value}]


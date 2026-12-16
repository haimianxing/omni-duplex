"""Optional local captions for a Realtime server that omits transcripts."""
from __future__ import annotations

import asyncio
import base64
import binascii
import io
import json
import logging
import os
import wave
from collections import deque
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

logger = logging.getLogger(__name__)
SendEvent = Callable[[dict], Awaitable[None]]

_SAMPLE_RATE = 24000
_BYTES_PER_SECOND = _SAMPLE_RATE * 2
_PRE_ROLL = _BYTES_PER_SECOND * 3 // 4
_MAX_AUDIO = _BYTES_PER_SECOND * 30
_NATIVE_GRACE = 0.25
# 首次冷加载可能超过 20 秒，字幕任务的等待也包含排队时间。
_RECOGNITION_TIMEOUT = 45
_MAX_TASKS = 4
# Share one CPU decoder across sessions. Reconnecting must not load a second model.
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="omni-asr")


@lru_cache(maxsize=1)
def _load_model(name: str):
    if name.startswith("sensevoice:"):
        import sherpa_onnx

        directory = Path(name.removeprefix("sensevoice:")).expanduser()
        model, tokens = directory / "model.int8.onnx", directory / "tokens.txt"
        if not model.is_file() or not tokens.is_file():
            raise FileNotFoundError("SenseVoice 本地模型文件不完整")
        return sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(model), tokens=str(tokens), num_threads=3, language="zh", use_itn=True,
        )
    from faster_whisper import WhisperModel

    return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)


async def prewarm() -> None:
    """在同一个 CPU 工作线程预加载权重，不能阻塞模型连接或事件转发。"""
    model = os.getenv("OMNI_LOCAL_ASR_MODEL", "").strip()
    if model:
        try:
            await asyncio.get_running_loop().run_in_executor(_executor, _load_model, model)
        except Exception as exc:
            logger.warning("Local transcription warmup failed (%s)", type(exc).__name__)


def _voice_samples(audio: io.BytesIO):
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    samples = decode_audio(audio, sampling_rate=16000)
    # VAD 只把关本机字幕，不裁掉句首，也不延迟或改变上行的模型音频。
    spans = get_speech_timestamps(
        samples, VadOptions(threshold=0.35, min_speech_duration_ms=80, speech_pad_ms=120)
    )
    return samples if spans else None


def _decode(model: str, pcm: bytes) -> str:
    # WAV supplies the actual rate so faster-whisper resamples 24 kHz to 16 kHz.
    audio = io.BytesIO()
    with wave.open(audio, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(_SAMPLE_RATE)
        output.writeframes(pcm)
    audio.seek(0)
    if model.startswith("sensevoice:"):
        samples = _voice_samples(audio)
        if samples is None:
            return ""
        decoder = _load_model(model)
        stream = decoder.create_stream()
        stream.accept_waveform(16000, samples)
        decoder.decode_stream(stream)
        return stream.result.text.strip()

    segments, _ = _load_model(model).transcribe(
        # 短促或近乎静音的回答容易复述提示词，避免向解码器注入自然语言。
        audio, language="zh", beam_size=1, condition_on_previous_text=False, temperature=0.0,
    )
    return "".join(
        segment.text for segment in segments
        # 短应答常同时有较高静音概率和很高文字置信度，单凭静音概率会误删。
        if segment.avg_logprob > -1.0 and (
            segment.no_speech_prob < 0.6 or (segment.no_speech_prob < 0.8 and segment.avg_logprob > -0.4)
        )
    ).strip()


async def _recognize(model: str, pcm: bytes) -> str:
    return await asyncio.get_running_loop().run_in_executor(_executor, _decode, model, pcm)


def _event(raw: str | bytes) -> dict:
    try:
        event = json.loads(raw)
    except (UnicodeDecodeError, ValueError):
        return {}
    return event if isinstance(event, dict) else {}


def _has_native_text(data: dict) -> bool:
    for key in ("text", "transcript"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return True
    for key in ("part", "item", "response"):
        nested = data.get(key)
        if isinstance(nested, dict) and _has_native_text(nested):
            return True
    for key in ("output", "content"):
        parts = data.get(key)
        if isinstance(parts, list) and any(
            isinstance(part, dict) and _has_native_text(part) for part in parts
        ):
            return True
    return False


def _pcm(encoded: object, rate: object) -> bytes:
    if rate != _SAMPLE_RATE or not isinstance(encoded, str) or len(encoded) > _MAX_AUDIO * 2:
        return b""
    try:
        audio = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return b""
    return audio if len(audio) % 2 == 0 else b""


class TranscriptionObserver:
    """Track only the PCM for this socket and correlate captions by committed item."""

    def __init__(self, model: str, send_json: SendEvent):
        self.model = model
        self.send_json = send_json
        self._audio = bytearray()
        self._speaking = False
        self._item_id = None
        self._stopped: deque[tuple[str | None, bytes]] = deque(maxlen=2)
        self._committed: deque[str] = deque(maxlen=128)
        self._native: deque[str] = deque(maxlen=128)
        self._tasks: dict[tuple[str, str], asyncio.Task] = {}
        self._responses: dict[str, bytearray] = {}
        self._finished: deque[str] = deque(maxlen=128)
        self._active_response: str | None = None

    def observe_client(self, raw: str | bytes) -> None:
        event = _event(raw)
        if event.get("type") == "response.cancel":
            self._discard_response(event.get("response_id") or self._active_response)
            return
        if event.get("type") == "input_audio_buffer.clear":
            self._reset_input()
            return
        if event.get("type") != "input_audio_buffer.append":
            return
        self._audio.extend(_pcm(event.get("audio"), event.get("sample_rate_hz", _SAMPLE_RATE)))
        # The VAD start event arrives after the first speech frames have been sent.
        limit = _MAX_AUDIO if self._speaking else _PRE_ROLL
        if len(self._audio) > limit:
            del self._audio[:-limit]

    def observe_upstream(self, message: str | bytes) -> None:
        event = _event(message)
        kind = event.get("type")
        if isinstance(kind, str) and kind.startswith("response."):
            self._observe_response(kind, event)
            return
        item = event.get("item_id")
        if not isinstance(item, str) or not item:
            item = None
        if kind == "conversation.item.input_audio_transcription.completed":
            if item and (event.get("transcript") or event.get("text")):
                self._native.append(item)
                if task := self._tasks.get(("user", item)):
                    task.cancel()
        elif kind == "input_audio_buffer.speech_started":
            self._speaking = True
            self._item_id = item or self._item_id
        elif kind == "input_audio_buffer.speech_stopped" and self._speaking:
            self._stopped.append(self._take_speech(item))
        elif kind == "input_audio_buffer.committed":
            self._commit(item)

    def _discard_response(self, reply: str | None) -> None:
        if not isinstance(reply, str) or not reply:
            return
        self._responses.pop(reply, None)
        if reply not in self._finished:
            self._finished.append(reply)
        if task := self._tasks.get(("assistant", reply)):
            task.cancel()

    def _observe_response(self, kind: str, event: dict) -> None:
        response = event.get("response")
        response = response if isinstance(response, dict) else {}
        reply = event.get("response_id") or response.get("id")
        if not isinstance(reply, str) or not reply:
            return
        delta = event.get("delta")
        has_text_delta = kind.endswith(("text.delta", "transcript.delta")) and (
            isinstance(delta, str) and delta.strip()
        )
        if has_text_delta or _has_native_text(event) or kind in (
            "response.canceled", "response.cancelled", "response.failed"
        ):
            self._discard_response(reply)
            return
        if reply in self._finished:
            return
        if kind == "response.created":
            self._active_response = reply
        elif kind in ("response.output_audio.delta", "response.audio.delta"):
            self._active_response = reply
            chunk = _pcm(delta, event.get("sample_rate_hz", _SAMPLE_RATE))
            if reply not in self._responses and len(self._responses) >= _MAX_TASKS:
                self._discard_response(next(iter(self._responses)))
            buffer = self._responses.setdefault(reply, bytearray())
            # Never turn partial, corrupt or truncated audio into a full caption.
            if not chunk or len(buffer) + len(chunk) > _MAX_AUDIO:
                self._discard_response(reply)
                return
            buffer.extend(chunk)
        elif kind == "response.done":
            self._finished.append(reply)
            pcm = self._responses.pop(reply, None)
            if response.get("status") == "completed" and pcm:
                self._schedule("assistant", reply, bytes(pcm))

    def _take_speech(self, item: str | None) -> tuple[str | None, bytes]:
        speech = (item or self._item_id, bytes(self._audio))
        self._audio.clear()
        self._speaking = False
        self._item_id = None
        return speech

    def _take_for_commit(self, item: str | None) -> tuple[str | None, bytes] | None:
        # Commits can arrive in a different order from VAD stops. An active
        # turn may also commit before its stop, while an older turn waits.
        if item:
            for index, speech in enumerate(self._stopped):
                if speech[0] == item:
                    del self._stopped[index]
                    return speech
            if self._speaking and self._item_id == item:
                return self._take_speech(item)

        # Some servers assign the final ID only at commit, in capture order.
        if self._stopped:
            return self._stopped.popleft()
        if self._speaking:
            return self._take_speech(self._item_id)
        return None

    def _commit(self, item: str | None) -> None:
        # A replay from an earlier turn must not consume the new microphone buffer.
        if item and item in self._committed:
            return
        speech = self._take_for_commit(item)
        if speech is None:
            return
        original_id, pcm = speech
        item = item or original_id
        if not item or item in self._committed or not pcm:
            return
        self._committed.append(item)
        if item not in self._native and original_id not in self._native:
            self._schedule("user", item, pcm)

    def _schedule(self, role: str, identifier: str, pcm: bytes) -> None:
        key = (role, identifier)
        if len(self._tasks) >= _MAX_TASKS or key in self._tasks:
            return
        task = asyncio.create_task(self._caption(role, identifier, pcm))
        self._tasks[key] = task
        task.add_done_callback(lambda _: self._tasks.pop(key, None))

    async def _caption(self, role: str, identifier: str, pcm: bytes) -> None:
        try:
            await asyncio.sleep(_NATIVE_GRACE)
            if role == "assistant" and not any(abs(s) > 48 for s in memoryview(pcm).cast("h")):
                return
            text = await asyncio.wait_for(_recognize(self.model, pcm), _RECOGNITION_TIMEOUT)
            if not text.strip():
                return
            if role == "assistant":
                event = {"type": "proxy.assistant_transcript", "response_id": identifier}
            else:
                event = {
                    "type": "conversation.item.input_audio_transcription.completed",
                    "item_id": identifier,
                    "content_index": 0,
                }
            await self.send_json({**event, "transcript": text, "source": "local"})
        except Exception as exc:
            # The model connection stays usable even if the optional decoder fails.
            logger.warning("Local transcription skipped (%s)", type(exc).__name__)

    def _reset_input(self) -> None:
        self._audio.clear()
        self._stopped.clear()
        self._item_id = None
        self._speaking = False

    async def aclose(self) -> None:
        self._reset_input()
        self._responses.clear()
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def create_observer(send_json: SendEvent) -> TranscriptionObserver | None:
    model = os.getenv("OMNI_LOCAL_ASR_MODEL", "").strip()
    return TranscriptionObserver(model, send_json) if model else None

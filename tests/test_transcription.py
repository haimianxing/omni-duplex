"""Exercise the optional speech observer without a model download or a microphone."""
import asyncio
import base64
import json
from unittest.mock import AsyncMock

import pytest

from omni_duplex import transcription


def append(observer, pcm):
    observer.observe_client(json.dumps({
        "type": "input_audio_buffer.append",
        "audio": base64.b64encode(pcm).decode(),
        "sample_rate_hz": 24000,
    }))


def vad(observer, event, item=None):
    observer.observe_upstream(json.dumps({
        "type": f"input_audio_buffer.{event}",
        "item_id": item,
    }).encode())


def utterance(observer, item, pcm):
    vad(observer, "speech_started", item)
    append(observer, pcm)
    vad(observer, "speech_stopped", item)
    vad(observer, "committed", item)


@pytest.fixture
async def session(monkeypatch):
    monkeypatch.setenv("OMNI_LOCAL_ASR_MODEL", "small")
    monkeypatch.setattr(transcription, "_NATIVE_GRACE", 0)
    events = asyncio.Queue()
    observer = transcription.create_observer(events.put)
    try:
        yield observer, events
    finally:
        await observer.aclose()


def test_disabled_by_default(monkeypatch):
    monkeypatch.delenv("OMNI_LOCAL_ASR_MODEL", raising=False)
    assert transcription.create_observer(AsyncMock()) is None


async def test_commit_uses_real_item_id_and_preserves_pre_roll_across_late_vad(session, monkeypatch):
    observer, events = session
    audio = {}

    async def recognize(model, pcm):
        assert model == "small"
        key = "你好" if b"aa" in pcm else "我想换个问题"
        audio[key] = pcm
        return key

    monkeypatch.setattr(transcription, "_recognize", recognize)
    append(observer, b"pp" * 1200)
    vad(observer, "speech_started")
    append(observer, b"aa" * 4800)
    vad(observer, "speech_stopped")
    append(observer, b"qq" * 1200)
    vad(observer, "committed", "u1")
    vad(observer, "committed", "u1")
    utterance(observer, "u2", b"bb" * 4800)

    replies = [await asyncio.wait_for(events.get(), 1) for _ in range(2)]
    assert {r["item_id"]: r["transcript"] for r in replies} == {"u1": "你好", "u2": "我想换个问题"}
    assert all(r["source"] == "local" and r["type"] == "conversation.item.input_audio_transcription.completed" for r in replies)
    assert audio == {"你好": b"pp" * 1200 + b"aa" * 4800, "我想换个问题": b"qq" * 1200 + b"bb" * 4800}
    assert events.empty()


async def test_native_result_wins_even_during_recognition(session, monkeypatch):
    observer, events = session
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def recognize(model, pcm):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise

    monkeypatch.setattr(transcription, "_recognize", recognize)
    utterance(observer, "u1", b"aa" * 4800)
    await asyncio.wait_for(started.wait(), 1)
    observer.observe_upstream(json.dumps({
        "type": "conversation.item.input_audio_transcription.completed",
        "item_id": "u1", "transcript": "原生结果",
    }))
    await asyncio.wait_for(cancelled.wait(), 1)
    assert events.empty()


async def test_clear_bad_frames_and_empty_turn_never_create_text(session, monkeypatch):
    observer, events = session
    recognize = AsyncMock(return_value="第二轮")
    monkeypatch.setattr(transcription, "_recognize", recognize)
    for invalid in ("not-json", b"\xff", "[]", '{"type":"input_audio_buffer.append","audio":"!"}'):
        observer.observe_client(invalid)
        observer.observe_upstream(invalid)
    vad(observer, "speech_started", "u1")
    append(observer, b"aa" * 1200)
    observer.observe_client('{"type":"input_audio_buffer.clear"}')
    vad(observer, "committed", "u1")
    utterance(observer, "u2", b"bb" * 4800)
    reply = await asyncio.wait_for(events.get(), 1)
    assert reply["item_id"] == "u2"
    recognize.assert_awaited_once_with("small", b"bb" * 4800)


async def test_timeout_does_not_block_following_turn(session, monkeypatch):
    observer, events = session
    monkeypatch.setattr(transcription, "_RECOGNITION_TIMEOUT", 0.05)

    async def recognize(model, pcm):
        if pcm.startswith(b"aa"):
            await asyncio.Event().wait()
        if pcm.startswith(b"bb"):
            raise ValueError("model unavailable")
        return "第三轮"

    monkeypatch.setattr(transcription, "_recognize", recognize)
    for item, sample in [("u1", b"aa"), ("u2", b"bb"), ("u3", b"cc")]:
        utterance(observer, item, sample * 4800)
    assert (await asyncio.wait_for(events.get(), 1))["item_id"] == "u3"
    await asyncio.sleep(0.08)
    assert events.empty()


async def test_replayed_commit_must_not_consume_following_turn(session, monkeypatch):
    observer, events = session
    recognize = AsyncMock(side_effect=["第一轮", "第二轮"])
    monkeypatch.setattr(transcription, "_recognize", recognize)
    utterance(observer, "u1", b"aa" * 4800)
    vad(observer, "speech_started", "u2")
    append(observer, b"bb" * 4800)
    vad(observer, "committed", "u1")
    vad(observer, "speech_stopped", "u2")
    vad(observer, "committed", "u2")
    messages = [await asyncio.wait_for(events.get(), 0.2) for _ in range(2)]
    assert [m["item_id"] for m in messages] == ["u1", "u2"]


async def test_native_before_commit_releases_the_correct_audio(session, monkeypatch):
    observer, events = session
    recognize = AsyncMock(return_value="第二轮")
    monkeypatch.setattr(transcription, "_recognize", recognize)
    vad(observer, "speech_started", "u1")
    append(observer, b"aa" * 4800)
    vad(observer, "speech_stopped", "u1")
    observer.observe_upstream(json.dumps({
        "type": "conversation.item.input_audio_transcription.completed",
        "item_id": "u1", "transcript": "第一轮",
    }))
    vad(observer, "committed", "u1")
    utterance(observer, "u2", b"bb" * 4800)
    assert (await asyncio.wait_for(events.get(), 1))["item_id"] == "u2"
    recognize.assert_awaited_once_with("small", b"bb" * 4800)


async def test_close_while_recognizing_does_not_send_late_text(session, monkeypatch):
    observer, events = session
    started = asyncio.Event()

    async def slow_decoder(model, pcm):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(transcription, "_recognize", slow_decoder)
    utterance(observer, "u1", b"aa" * 4800)
    await asyncio.wait_for(started.wait(), 1)
    await asyncio.wait_for(observer.aclose(), 0.2)
    assert events.empty()


@pytest.mark.parametrize("second_stopped", [True, False], ids=["both-stopped", "second-active"])
async def test_out_of_order_commits_match_audio_by_item_id(session, monkeypatch, second_stopped):
    observer, events = session

    async def recognize(model, pcm):
        return {b"aa" * 4800: "第一句", b"bb" * 4800: "第二句"}[pcm]

    monkeypatch.setattr(transcription, "_recognize", recognize)
    vad(observer, "speech_started", "u1")
    append(observer, b"aa" * 4800)
    vad(observer, "speech_stopped", "u1")
    vad(observer, "speech_started", "u2")
    append(observer, b"bb" * 4800)
    if second_stopped:
        vad(observer, "speech_stopped", "u2")
    vad(observer, "committed", "u2")
    vad(observer, "committed", "u1")

    replies = [await asyncio.wait_for(events.get(), 1) for _ in range(2)]
    assert {r["item_id"]: r["transcript"] for r in replies} == {"u1": "第一句", "u2": "第二句"}


@pytest.mark.parametrize("vad_id", [None, "temporary-id"])
async def test_commit_can_assign_a_new_item_id(session, monkeypatch, vad_id):
    observer, events = session
    recognize = AsyncMock(return_value="第一句")
    monkeypatch.setattr(transcription, "_recognize", recognize)
    vad(observer, "speech_started", vad_id)
    append(observer, b"aa" * 4800)
    vad(observer, "speech_stopped", vad_id)
    vad(observer, "committed", "official-id")
    assert (await asyncio.wait_for(events.get(), 1))["item_id"] == "official-id"
    recognize.assert_awaited_once_with("small", b"aa" * 4800)


def assistant_audio(observer, reply_id, pcm, rate=24000):
    observer.observe_upstream(json.dumps({
        "type": "response.output_audio.delta", "response_id": reply_id,
        "sample_rate_hz": rate, "delta": base64.b64encode(pcm).decode(),
    }))


def assistant_done(observer, reply_id, status="completed", transcript=""):
    observer.observe_upstream(json.dumps({
        "type": "response.done",
        "response": {"id": reply_id, "status": status, "output": [
            {"content": [{"type": "output_audio", "transcript": transcript}]}
        ]},
    }))


async def test_audio_only_assistant_is_captioned_once_after_completion(session, monkeypatch):
    observer, events = session
    recognize = AsyncMock(return_value="听到了。")
    monkeypatch.setattr(transcription, "_recognize", recognize)
    first, second = b"aa" * 4800, b"bb" * 2400
    assistant_audio(observer, "r1", first)
    assistant_audio(observer, "r2", b"cc" * 4800)
    assistant_audio(observer, "r1", second)
    await asyncio.sleep(0.01)
    recognize.assert_not_awaited()
    assistant_done(observer, "r2", transcript="原生字幕")
    assistant_done(observer, "r1")
    reply = await asyncio.wait_for(events.get(), 0.5)
    assert reply == {
        "type": "proxy.assistant_transcript", "response_id": "r1",
        "transcript": "听到了。", "source": "local",
    }
    assistant_audio(observer, "r1", first)
    assistant_done(observer, "r1")
    await asyncio.sleep(0.01)
    recognize.assert_awaited_once_with("small", first + second)
    assert events.empty()


@pytest.mark.parametrize("skip", [
    "native-delta", "native-text", "native-part", "native-final", "late-native",
    "cancelled", "client-cancel", "failed", "silent", "wrong-rate", "invalid", "overflow", "closed",
])
async def test_assistant_fallback_requires_valid_untranscribed_audio(session, monkeypatch, skip):
    observer, events = session
    recognize = AsyncMock(return_value="不应展示")
    monkeypatch.setattr(transcription, "_recognize", recognize)
    if skip == "overflow":
        monkeypatch.setattr(transcription, "_MAX_AUDIO", 12000)
    if skip == "native-delta":
        observer.observe_upstream(json.dumps({
            "type": "response.output_audio_transcript.delta", "response_id": "r", "delta": "原生",
        }))
    pcm = (b"\0\0" if skip == "silent" else b"aa") * 4800
    assistant_audio(observer, "r", pcm, rate=16000 if skip == "wrong-rate" else 24000)
    if skip == "native-text":
        observer.observe_upstream(json.dumps({
            "type": "response.output_text.done", "response_id": "r", "text": "已有回复",
        }))
    if skip == "native-part":
        observer.observe_upstream(json.dumps({
            "type": "response.content_part.done", "response_id": "r", "part": {"text": "已有回复"},
        }))
    if skip == "client-cancel":
        observer.observe_client('{"type":"response.cancel","response_id":"r"}')
    if skip in ("invalid", "overflow"):
        assistant_audio(observer, "r", b"x" if skip == "invalid" else pcm)
    status = skip if skip in ("failed", "cancelled") else "completed"
    assistant_done(observer, "r", status, transcript="已有字幕" if skip == "native-final" else "")
    if skip == "late-native":
        observer.observe_upstream(json.dumps({
            "type": "response.output_audio_transcript.done", "response_id": "r", "transcript": "原生",
        }))
    if skip == "closed":
        await observer.aclose()
    await asyncio.sleep(0.01)
    recognize.assert_not_awaited()
    assert events.empty()


def test_short_unclear_audio_never_echoes_decoder_instructions(monkeypatch):
    from types import SimpleNamespace

    def transcribe(audio, **options):
        # A weak clip can cause Whisper to repeat a natural-language prompt.
        prompt = options.get("initial_prompt") or ""
        return [SimpleNamespace(text=prompt.removeprefix("你好，"),
                                no_speech_prob=0.9, avg_logprob=-1.45)], None

    monkeypatch.setattr(transcription, "_load_model", lambda name: SimpleNamespace(transcribe=transcribe))
    assert transcription._decode("small", b"\x03\x00" * 11000) == ""


def test_high_confidence_short_speech_is_not_discarded_as_silence(monkeypatch):
    from types import SimpleNamespace

    def transcribe(audio, **options):
        return [
            SimpleNamespace(text="短句", no_speech_prob=0.64, avg_logprob=-0.22),
            SimpleNamespace(text="不可靠", no_speech_prob=0.8, avg_logprob=-1.2),
        ], None

    monkeypatch.setattr(transcription, "_load_model", lambda name: SimpleNamespace(transcribe=transcribe))
    assert transcription._decode("small", b"\x00\x10" * 11000) == "短句"


def test_sensevoice_skips_weak_or_non_speech_and_preserves_acronyms(monkeypatch):
    from unittest.mock import Mock
    from types import SimpleNamespace

    decoder = Mock()
    stream = decoder.create_stream.return_value
    stream.result = SimpleNamespace(text="  ASR 和 ASMR 是不同的。 ")
    monkeypatch.setattr(transcription, "_load_model", lambda name: decoder)
    monkeypatch.setattr(transcription, "_voice_samples", lambda audio: None)
    assert transcription._decode("sensevoice:/models/voice", bytes(24000)) == ""
    decoder.create_stream.assert_not_called()
    samples = object()
    monkeypatch.setattr(transcription, "_voice_samples", lambda audio: samples)
    assert transcription._decode("sensevoice:/models/voice", b"\x00\x10" * 11000) == "ASR 和 ASMR 是不同的。"
    stream.accept_waveform.assert_called_once_with(16000, samples)
    decoder.decode_stream.assert_called_once_with(stream)

"""Full-duplex session state and cancellation semantics."""

from __future__ import annotations

import asyncio
from typing import Any

from .business import BusinessChatClient
from .config import OmniSettings


class OmniSession:
    def __init__(
        self,
        *,
        client: Any,
        session_id: str,
        settings: OmniSettings | None = None,
        business_client: BusinessChatClient | None = None,
    ):
        self.client = client
        self.session_id = session_id
        self.settings = settings or OmniSettings.from_env()
        self.business_client = business_client
        self.output_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._audio_chunks: list[str] = []
        self._video_frames: list[str] = []
        self._audio_mime = "audio/pcm"
        self._sample_rate = 16000
        self._video_mime = "image/jpeg"

    async def handle_event(self, event: dict[str, Any]) -> None:
        event_type = str(event.get("type", ""))
        if event_type == "interrupt":
            await self._cancel_turn(event.get("turn_id"))
            await self.output_queue.put(
                {"type": "gateway_status", "status": "interrupted", "session_id": self.session_id}
            )
            return
        if event_type == "audio_chunk":
            self._audio_chunks.append(str(event.get("audio", "")))
            self._audio_chunks = self._audio_chunks[-self.settings.max_buffered_chunks :]
            self._audio_mime = str(event.get("audio_mime", self._audio_mime))
            self._sample_rate = int(event.get("sample_rate", self._sample_rate))
            return
        if event_type == "video_frame":
            self._video_frames.append(str(event.get("frame", "")))
            self._video_frames = self._video_frames[-10:]
            self._video_mime = str(event.get("video_mime", self._video_mime))
            return
        if event_type != "turn_commit":
            await self.output_queue.put(
                {"type": "gateway_status", "status": "ignored", "event_type": event_type}
            )
            return

        turn_id = str(event.get("turn_id") or f"turn-{len(self._tasks) + 1}")
        event = dict(event)
        event.update(
            {
                "session_id": self.session_id,
                "turn_id": turn_id,
                "audio_chunks": list(self._audio_chunks),
                "video_frames": list(self._video_frames),
                "audio_mime": self._audio_mime,
                "sample_rate": self._sample_rate,
                "video_mime": self._video_mime,
            }
        )
        self._audio_chunks.clear()
        self._video_frames.clear()
        task = asyncio.create_task(self._run_turn(turn_id, event), name=f"omni-turn-{turn_id}")
        self._tasks[turn_id] = task
        task.add_done_callback(lambda _: self._tasks.pop(turn_id, None))

    async def _run_turn(self, turn_id: str, event: dict[str, Any]) -> None:
        try:
            async for output in self.client.stream_event(event):
                await self.output_queue.put({"turn_id": turn_id, **output})

            text = str(event.get("text", "")).strip()
            if self.business_client and self.settings.forward_business_turns and text:
                try:
                    result = await self.business_client.commit_turn(
                        session_id=self.session_id,
                        turn_id=turn_id,
                        text=text,
                    )
                    await self.output_queue.put(
                        {"type": "business_result", "turn_id": turn_id, "result": result}
                    )
                except Exception as exc:
                    # Business workflow availability must not erase a successful
                    # Omni response; expose it as a separate recoverable event.
                    await self.output_queue.put(
                        {
                            "type": "business_error",
                            "turn_id": turn_id,
                            "code": exc.__class__.__name__,
                            "message": str(exc),
                        }
                    )
            await self.output_queue.put(
                {"type": "gateway_status", "status": "turn_done", "turn_id": turn_id}
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self.output_queue.put(
                {
                    "type": "gateway_error",
                    "turn_id": turn_id,
                    "code": exc.__class__.__name__,
                    "message": str(exc),
                }
            )

    async def _cancel_turn(self, turn_id: Any) -> None:
        targets = list(self._tasks.items()) if not turn_id else [(str(turn_id), self._tasks.get(str(turn_id)))]
        for _, task in targets:
            if task is not None and not task.done():
                task.cancel()
        if targets:
            await asyncio.gather(*(task for _, task in targets if task is not None), return_exceptions=True)

    async def close(self) -> None:
        await self._cancel_turn(None)
        if self.business_client:
            await self.business_client.close()


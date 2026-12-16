"""Bridge committed speech turns into the existing workflow API."""

from __future__ import annotations

from typing import Any

import aiohttp


class BusinessChatClient:
    def __init__(self, url: str, session: aiohttp.ClientSession | None = None):
        self.url = url
        self._session = session
        self._owns_session = session is None

    async def start(self) -> None:
        if self._session is None:
            self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30))

    async def close(self) -> None:
        if self._owns_session and self._session is not None:
            await self._session.close()
            self._session = None

    async def commit_turn(self, *, session_id: str, turn_id: str, text: str) -> dict[str, Any]:
        if not self.url or not text.strip():
            return {"skipped": True}
        await self.start()
        assert self._session is not None
        payload = {
            "system_parameters": {
                "conversation_id": session_id,
                "call_id": session_id,
            },
            "custom_parameters": {
                "voice_session_id": session_id,
                "turn_id": turn_id,
                "transcript": text,
                "event_type": "voice_turn_commit",
            },
        }
        async with self._session.post(self.url, json=payload) as response:
            body = await response.text()
            if response.status >= 400:
                return {"ok": False, "status": response.status, "body": body[:500]}
            try:
                import json

                value = json.loads(body)
            except ValueError:
                value = {"raw": body}
            return {"ok": True, "data": value}


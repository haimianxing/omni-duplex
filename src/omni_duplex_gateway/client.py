"""Async HTTP adapter for the EAS Omni predictor."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import aiohttp

from .config import OmniSettings
from .protocol import build_upstream_payload, normalize_upstream_body, parse_sse_line


class OmniServiceError(RuntimeError):
    """Base error raised by the remote Omni service adapter."""


class OmniServiceUnavailable(OmniServiceError):
    """The remote predictor is not ready or returned a transient gateway error."""


class OmniServiceClient:
    def __init__(self, settings: OmniSettings, session: aiohttp.ClientSession | None = None):
        self.settings = settings
        self._session = session
        self._owns_session = session is None

    async def __aenter__(self) -> "OmniServiceClient":
        await self.start()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.close()

    async def start(self) -> None:
        if self._session is None:
            timeout = aiohttp.ClientTimeout(total=self.settings.timeout_seconds)
            self._session = aiohttp.ClientSession(timeout=timeout)

    async def close(self) -> None:
        if self._owns_session and self._session is not None:
            await self._session.close()
            self._session = None

    def _headers(self) -> dict[str, str]:
        headers = {
            "Accept": "application/json, text/event-stream, text/plain",
            "Content-Type": "application/json",
        }
        if self.settings.service_token:
            headers["Authorization"] = f"Bearer {self.settings.service_token}"
        return headers

    def _candidate_urls(self) -> list[str]:
        """Support both the EAS deployment root and its OpenAI-compatible path."""

        base = self.settings.service_url.rstrip("/")
        if base.endswith("/v1/chat/completions"):
            return [base]
        return [base, f"{base}/v1/chat/completions"]

    async def stream_event(self, event: dict[str, Any]) -> AsyncIterator[dict[str, Any]]:
        if not self.settings.service_url:
            raise OmniServiceError("OMNI_SERVICE_URL is not configured")
        await self.start()
        assert self._session is not None

        payload = build_upstream_payload(event, session_id=str(event.get("session_id", "")))
        transient = {502, 503, 504}
        last_error: Exception | None = None

        urls = self._candidate_urls()
        for url_index, url in enumerate(urls):
            for attempt in range(self.settings.retry_attempts):
                try:
                    async with self._session.post(
                        url,
                        json=payload,
                        headers=self._headers(),
                    ) as response:
                        if response.status == 404 and url_index + 1 < len(urls):
                            # The deployment root is reachable, but the model API is
                            # mounted below /v1/chat/completions.
                            break
                        if response.status in transient:
                            body = (await response.text())[:300]
                            raise OmniServiceUnavailable(
                                f"Omni service returned {response.status}: {body}"
                            )
                        if response.status >= 400:
                            body = (await response.text())[:500]
                            raise OmniServiceError(
                                f"Omni service returned {response.status}: {body}"
                            )

                        content_type = response.headers.get("content-type", "").lower()
                        if "text/event-stream" in content_type:
                            async for raw_line in response.content:
                                line = raw_line.decode("utf-8", errors="replace").strip()
                                parsed = parse_sse_line(line)
                                if parsed is not None:
                                    yield parsed
                            return

                        body = await response.read()
                        for item in normalize_upstream_body(body):
                            yield item
                        return
                except OmniServiceUnavailable as exc:
                    last_error = exc
                    if attempt + 1 >= self.settings.retry_attempts:
                        break
                    await asyncio.sleep(self.settings.retry_backoff_seconds * (attempt + 1))
                except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
                    last_error = exc
                    if attempt + 1 >= self.settings.retry_attempts:
                        break
                    await asyncio.sleep(self.settings.retry_backoff_seconds * (attempt + 1))

        raise OmniServiceUnavailable(str(last_error or "Omni service unavailable"))

    async def probe(self) -> dict[str, Any]:
        """Run a small text probe without exposing the service token."""

        events = []
        async for event in self.stream_event(
            {
                "type": "probe",
                "session_id": "gateway-probe",
                "text": "ping",
                "stream": False,
            }
        ):
            events.append(event)
        return {"ok": True, "events": events}


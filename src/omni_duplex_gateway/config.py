"""Environment-backed configuration for the Omni gateway."""

from __future__ import annotations

import os
from dataclasses import dataclass


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True, slots=True)
class OmniSettings:
    service_url: str
    service_token: str
    business_chat_url: str
    timeout_seconds: float = 20.0
    retry_attempts: int = 3
    retry_backoff_seconds: float = 1.0
    max_buffered_chunks: int = 120
    forward_business_turns: bool = False

    @classmethod
    def from_env(cls) -> "OmniSettings":
        return cls(
            service_url=os.getenv("OMNI_SERVICE_URL", "").strip(),
            service_token=os.getenv("OMNI_SERVICE_TOKEN", "").strip(),
            business_chat_url=os.getenv(
                "OMNI_BUSINESS_CHAT_URL", "http://127.0.0.1:8080/api/chat"
            ).strip(),
            timeout_seconds=float(os.getenv("OMNI_TIMEOUT_SECONDS", "20")),
            retry_attempts=max(1, int(os.getenv("OMNI_RETRY_ATTEMPTS", "3"))),
            retry_backoff_seconds=max(
                0.0, float(os.getenv("OMNI_RETRY_BACKOFF_SECONDS", "1"))
            ),
            max_buffered_chunks=max(1, int(os.getenv("OMNI_MAX_BUFFERED_CHUNKS", "120"))),
            # The standalone voice demo should work without the main business
            # service; callers can opt into the workflow bridge explicitly.
            forward_business_turns=_env_bool("OMNI_FORWARD_BUSINESS_TURNS", False),
        )

    @property
    def configured(self) -> bool:
        return bool(self.service_url)


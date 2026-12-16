"""FastAPI routes for browser-side full-duplex sessions."""

from __future__ import annotations

import asyncio
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse

from .business import BusinessChatClient
from .client import OmniServiceClient
from .config import OmniSettings
from .session import OmniSession


def create_router(settings: OmniSettings | None = None) -> APIRouter:
    settings = settings or OmniSettings.from_env()
    router = APIRouter(prefix="/api/omni")

    @router.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "service_configured": settings.configured}

    @router.get("/readyz")
    async def readyz() -> dict[str, Any]:
        if not settings.configured:
            return {"ready": False, "reason": "OMNI_SERVICE_URL is not configured"}
        client = OmniServiceClient(settings)
        try:
            result = await client.probe()
            return {"ready": True, **result}
        except Exception as exc:
            return {"ready": False, "reason": str(exc)}
        finally:
            await client.close()

    @router.get("/demo", response_class=HTMLResponse)
    async def demo() -> str:
        demo_path = Path(__file__).resolve().parents[2] / "omni_duplex" / "web" / "index.html"
        return demo_path.read_text(encoding="utf-8")

    @router.websocket("/ws")
    async def omni_socket(websocket: WebSocket) -> None:
        await websocket.accept()
        session_id = websocket.query_params.get("session_id") or str(uuid.uuid4())
        client = OmniServiceClient(settings)
        business = BusinessChatClient(settings.business_chat_url)
        session = OmniSession(
            client=client,
            session_id=session_id,
            settings=settings,
            business_client=business,
        )

        async def sender() -> None:
            while True:
                await websocket.send_json(await session.output_queue.get())

        sender_task = asyncio.create_task(sender(), name=f"omni-sender-{session_id}")
        await websocket.send_json(
            {"type": "gateway_status", "status": "connected", "session_id": session_id}
        )
        try:
            while True:
                event = await websocket.receive_json()
                if not isinstance(event, dict):
                    await websocket.send_json({"type": "gateway_error", "message": "event must be an object"})
                    continue
                await session.handle_event(event)
        except WebSocketDisconnect:
            pass
        finally:
            sender_task.cancel()
            await asyncio.gather(sender_task, return_exceptions=True)
            await session.close()
            await client.close()

    return router


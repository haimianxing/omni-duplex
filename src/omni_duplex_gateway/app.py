"""Standalone FastAPI application for the local Omni gateway."""

from fastapi import FastAPI

from .config import OmniSettings
from .routes import create_router


def create_app(settings: OmniSettings | None = None) -> FastAPI:
    app = FastAPI(title="Omni Duplex Gateway", version="0.1.0")
    app.include_router(create_router(settings))
    return app


app = create_app()


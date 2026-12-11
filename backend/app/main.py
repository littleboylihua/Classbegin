"""FastAPI application entrypoint and core dependency providers."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.reflection import router as reflection_router
from app.api.schedule import router as schedule_router
from app.api.syllabus import router as syllabus_router
from app.config import Settings, get_settings
from app.dependencies import (
    close_cached_llm_client,
    get_backend_store,
    get_chunk_index,
    get_llm_client,
)


@asynccontextmanager
async def _lifespan(_application: FastAPI) -> AsyncIterator[None]:
    try:
        yield
    finally:
        await close_cached_llm_client()


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = get_settings()
    application = FastAPI(
        title="ClassBegin AI Engine",
        version="0.1.0",
        lifespan=_lifespan,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials="*" not in settings.cors_origins,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @application.get("/api/v1/health")
    def health(current_settings: Settings = Depends(get_settings)) -> dict[str, str]:
        return {"status": "ok", "model": current_settings.openai_model}

    application.include_router(schedule_router)
    application.include_router(syllabus_router)
    application.include_router(reflection_router)
    return application


app = create_app()

"""FastAPI application entrypoint and core dependency providers."""

from __future__ import annotations

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import Settings, get_settings
from app.llm.client import LLMClient, OpenAICompatibleClient


def get_llm_client() -> LLMClient:
    """Construct the configured OpenAI-compatible LLM client."""
    settings = get_settings()
    return OpenAICompatibleClient(
        base_url=settings.openai_base_url,
        api_key=settings.openai_api_key,
        model=settings.openai_model,
    )


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = get_settings()
    application = FastAPI(title="ClassBegin AI Engine", version="0.1.0")
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @application.get("/api/v1/health")
    def health(current_settings: Settings = Depends(get_settings)) -> dict[str, str]:
        return {"status": "ok", "model": current_settings.openai_model}

    return application


app = create_app()

"""Shared FastAPI dependency providers."""

from __future__ import annotations

from app.config import get_settings
from app.llm.client import LLMClient, OpenAICompatibleClient


def get_llm_client() -> LLMClient:
    """Construct the configured OpenAI-compatible LLM client."""
    settings = get_settings()
    return OpenAICompatibleClient(
        base_url=settings.openai_base_url,
        api_key=settings.openai_api_key,
        model=settings.openai_model,
    )

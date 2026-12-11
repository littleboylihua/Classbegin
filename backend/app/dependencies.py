"""Shared FastAPI dependency providers."""

from __future__ import annotations

from pathlib import Path

from app.config import get_settings
from app.llm.client import LLMClient, OpenAICompatibleClient
from app.storage.db import BackendStore


def get_llm_client() -> LLMClient:
    """Construct the configured OpenAI-compatible LLM client."""
    settings = get_settings()
    return OpenAICompatibleClient(
        base_url=settings.openai_base_url,
        api_key=settings.openai_api_key,
        model=settings.openai_model,
    )


def get_backend_store() -> BackendStore:
    """Construct and initialize the SQLite backend store under `settings.data_dir`."""
    settings = get_settings()
    store = BackendStore(Path(settings.data_dir) / "classbegin.db")
    store.init_db()
    return store

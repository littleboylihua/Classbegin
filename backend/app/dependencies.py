"""Shared FastAPI dependency providers."""

from __future__ import annotations

import threading
from pathlib import Path

from app.config import get_settings
from app.llm.client import LLMClient, OpenAICompatibleClient
from app.rag.vector_store import LocalChunkIndex
from app.storage.db import BackendStore

_llm_client_lock = threading.Lock()
_cached_llm_client: OpenAICompatibleClient | None = None
_cached_llm_config: tuple[str, str, str] | None = None


def get_llm_client() -> LLMClient:
    """Return a cached singleton OpenAI-compatible LLM client for active settings."""
    global _cached_llm_client, _cached_llm_config
    settings = get_settings()
    config_key = (
        settings.openai_base_url,
        settings.openai_api_key,
        settings.openai_model,
    )
    with _llm_client_lock:
        if _cached_llm_client is None or _cached_llm_config != config_key:
            _cached_llm_client = OpenAICompatibleClient(
                base_url=settings.openai_base_url,
                api_key=settings.openai_api_key,
                model=settings.openai_model,
            )
            _cached_llm_config = config_key
        return _cached_llm_client


async def close_cached_llm_client() -> None:
    """Close and clear the cached singleton LLM client on application shutdown."""
    global _cached_llm_client, _cached_llm_config
    with _llm_client_lock:
        client = _cached_llm_client
        _cached_llm_client = None
        _cached_llm_config = None
    if client is not None:
        await client.aclose()


def resolve_effective_llm_client(llm_client: LLMClient | None) -> LLMClient | None:
    """Return None when the injected LLM client is absent or unconfigured."""
    if llm_client is None:
        return None
    if not getattr(llm_client, "is_configured", True):
        return None
    return llm_client


def get_backend_store() -> BackendStore:
    """Construct the SQLite backend store under `settings.data_dir`."""
    settings = get_settings()
    return BackendStore(Path(settings.data_dir) / "classbegin.db")


def get_chunk_index() -> LocalChunkIndex:
    """Construct the local SQLite chunk index under `settings.data_dir`."""
    settings = get_settings()
    return LocalChunkIndex(Path(settings.data_dir) / "classbegin.db")

"""Application configuration loaded from environment variables and `.env`."""

from __future__ import annotations

from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for the local FastAPI AI engine."""

    openai_base_url: str = "https://api.openai.com/v1"
    openai_api_key: str = ""
    openai_model: str = "deepseek-chat"
    data_dir: str = "data"
    max_upload_bytes: int = 20 * 1024 * 1024
    max_pdf_pages: int = 300
    cors_origins: list[str] = ["*"]

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )


@lru_cache
def get_settings() -> Settings:
    """Return the cached singleton application settings."""
    return Settings()

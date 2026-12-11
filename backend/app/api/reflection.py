"""Weekly attendance reflection API endpoint."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.agents.reflection import WeeklyReflectionResponse, generate_weekly_reflection
from app.dependencies import get_llm_client
from app.llm.client import LLMClient, OpenAICompatibleClient
from app.schemas.schedule import AttendanceLogDTO, ScheduleStateDTO

router = APIRouter(prefix="/api/v1/reflection", tags=["reflection"])


def _resolve_effective_llm_client(llm_client: LLMClient | None) -> LLMClient | None:
    """Fall back to deterministic reflection when OpenAI API key is unconfigured."""
    if isinstance(llm_client, OpenAICompatibleClient):
        sdk_client = getattr(llm_client, "_client", None)
        if getattr(sdk_client, "api_key", None) == "not-configured":
            return None
    return llm_client


class WeeklyReflectionRequest(BaseModel):
    """Request payload for `POST /api/v1/reflection/weekly`."""

    logs: list[AttendanceLogDTO]
    state: ScheduleStateDTO


@router.post("/weekly", response_model=WeeklyReflectionResponse)
async def weekly_reflection(
    request: WeeklyReflectionRequest,
    llm_client: LLMClient = Depends(get_llm_client),
) -> WeeklyReflectionResponse:
    """Aggregate attendance metrics and generate a verified weekly reflection."""
    return await generate_weekly_reflection(
        logs=request.logs,
        state=request.state,
        llm_client=_resolve_effective_llm_client(llm_client),
    )

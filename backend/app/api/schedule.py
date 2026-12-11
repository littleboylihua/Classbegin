"""Schedule generation and SSE streaming API endpoints."""

from __future__ import annotations

from collections.abc import AsyncIterator

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.agents.planner_graph import PlannerStreamEvent, run_schedule_planner
from app.dependencies import get_llm_client
from app.llm.client import LLMClient
from app.schemas.schedule import ScheduleStateDTO, SyllabusItemDTO

router = APIRouter(prefix="/api/v1/schedule", tags=["schedule"])


class GenerateScheduleRequest(BaseModel):
    """Request payload for LangGraph Plan -> Verify -> Repair SSE generation."""

    state: ScheduleStateDTO
    goal: str
    syllabus_items: list[SyllabusItemDTO] = Field(default_factory=list)
    protected_groups: list[str] | None = None
    target_daily_lessons: int | None = None
    max_retries: int = Field(default=3, ge=0, le=5)


def _format_sse_event(event: PlannerStreamEvent) -> str:
    return f"event: {event.event}\ndata: {event.model_dump_json()}\n\n"


@router.post("/generate")
async def generate_schedule(
    request: GenerateScheduleRequest,
    llm_client: LLMClient = Depends(get_llm_client),
) -> StreamingResponse:
    """Stream schedule planning stages, violations, and verified proposal over SSE."""
    protected_groups = (
        set(request.protected_groups) if request.protected_groups is not None else None
    )

    async def event_stream() -> AsyncIterator[str]:
        async for event in run_schedule_planner(
            state=request.state,
            goal=request.goal,
            syllabus_items=request.syllabus_items,
            llm_client=llm_client,
            max_retries=request.max_retries,
            protected_groups=protected_groups,
            target_daily_lessons=request.target_daily_lessons,
        ):
            yield _format_sse_event(event)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )

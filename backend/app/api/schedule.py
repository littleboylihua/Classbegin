"""Schedule generation, chat editing, and SSE streaming API endpoints."""

from __future__ import annotations

from collections.abc import AsyncIterator

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from app.agents.chat_editor import ChatEditStreamEvent, run_chat_edit
from app.agents.planner_graph import PlannerStreamEvent, run_schedule_planner
from app.dependencies import get_backend_store, get_llm_client
from app.llm.client import LLMClient
from app.schemas.schedule import ScheduleStateDTO, SyllabusItemDTO
from app.storage.db import BackendStore

router = APIRouter(prefix="/api/v1/schedule", tags=["schedule"])


class GenerateScheduleRequest(BaseModel):
    """Request payload for LangGraph Plan -> Verify -> Repair SSE generation."""

    state: ScheduleStateDTO
    goal: str = Field(min_length=1)
    syllabus_items: list[SyllabusItemDTO] = Field(default_factory=list)
    protected_groups: list[str] | None = None
    target_daily_lessons: int | None = Field(default=None, ge=1)
    max_retries: int = Field(default=3, ge=0, le=3)

    @field_validator("goal")
    @classmethod
    def _reject_blank_goal(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Field must not be blank.")
        return value


class ChatEditRequest(BaseModel):
    """Request payload for sandboxed Tool Calling natural-language schedule edits."""

    session_id: str = Field(min_length=1)
    message: str = Field(min_length=1)
    state: ScheduleStateDTO
    protected_groups: list[str] | None = None

    @field_validator("session_id", "message")
    @classmethod
    def _reject_blank_strings(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Field must not be blank.")
        return value


def _format_sse_event(event: PlannerStreamEvent | ChatEditStreamEvent) -> str:
    return f"event: {event.event}\ndata: {event.model_dump_json()}\n\n"


def _sse_streaming_response(event_stream: AsyncIterator[str]) -> StreamingResponse:
    return StreamingResponse(
        event_stream,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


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

    return _sse_streaming_response(event_stream())


@router.post("/chat-edit")
async def chat_edit_schedule(
    request: ChatEditRequest,
    llm_client: LLMClient = Depends(get_llm_client),
    store: BackendStore = Depends(get_backend_store),
) -> StreamingResponse:
    """Stream Tool Calling schedule edits, reply text, and verified proposal over SSE."""
    protected_groups = (
        set(request.protected_groups) if request.protected_groups is not None else None
    )

    async def event_stream() -> AsyncIterator[str]:
        async for event in run_chat_edit(
            session_id=request.session_id,
            user_message=request.message,
            state=request.state,
            llm_client=llm_client,
            store=store,
            protected_groups=protected_groups,
        ):
            yield _format_sse_event(event)

    return _sse_streaming_response(event_stream())

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.config import Settings, get_settings
from app.dependencies import (
    close_cached_llm_client,
    get_llm_client as dep_get_llm_client,
    resolve_effective_llm_client,
)
from app.llm.client import OpenAICompatibleClient, ToolTurnResponse
from app.main import app, create_app, get_llm_client
from app.schemas.schedule import (
    AttendanceLogDTO,
    EditScope,
    ScheduleDiffOp,
    SchedulePlanProposal,
    ScheduleStateDTO,
    ScheduleTemplateDTO,
    SyllabusItemDTO,
    TimeBlockDTO,
    UsageStats,
    ValidationViolation,
    WeeklyAssignmentDTO,
)


def test_health_endpoint():
    client = TestClient(app)
    resp = client.get("/api/v1/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert "model" in body


def test_time_block_dto_rejects_out_of_bounds():
    with pytest.raises(Exception):
        TimeBlockDTO(
            id="b1",
            template_id="t1",
            section_group="wakeup",
            block_type="routine",
            title="起床",
            start_min=1500,
            end_min=1520,
            sort_order=1,
        )


def test_time_block_dto_rejects_inverted_or_zero_length_range():
    with pytest.raises(Exception):
        TimeBlockDTO(
            id="b1",
            template_id="t1",
            section_group="morning_class",
            block_type="class_slot",
            slot_index=1,
            title="第1节",
            start_min=500,
            end_min=500,
            sort_order=1,
        )
    with pytest.raises(Exception):
        TimeBlockDTO(
            id="b2",
            template_id="t1",
            section_group="morning_class",
            block_type="class_slot",
            slot_index=1,
            title="第1节",
            start_min=520,
            end_min=480,
            sort_order=1,
        )


def test_schedule_dtos_roundtrip():
    tpl = ScheduleTemplateDTO(id="tpl-default", name="默认高中作息", is_default=True)
    block = TimeBlockDTO(
        id="blk-1",
        template_id=tpl.id,
        section_group="morning_class",
        block_type="class_slot",
        slot_index=1,
        title="上午第1节",
        start_min=480,
        end_min=530,
        sort_order=1,
        start_bell_sound="class_start",
        end_bell_sound="class_end",
    )
    assignment = WeeklyAssignmentDTO(
        id="asg-1",
        day_of_week=1,
        slot_index=1,
        subject="高等数学",
        task_detail="极限与连续精练",
        syllabus_item_id="syl-1",
        source_ref="第1章 p.12",
    )
    log = AttendanceLogDTO(
        id="att-1",
        date_str="2026-12-11",
        day_of_week=5,
        slot_index=1,
        subject="高等数学",
        checked_in_at=1700000000,
        late_minutes=2,
        completion_status="completed",
    )
    syllabus_item = SyllabusItemDTO(
        id="syl-1",
        document_id="doc-1",
        title="第1章 极限",
        subject="高等数学",
        estimated_lessons=2,
        source_ref="第1章 p.1-15",
    )
    state = ScheduleStateDTO(
        templates=[tpl],
        blocks_by_template_id={tpl.id: [block]},
        weekday_map={1: tpl.id},
        assignments=[assignment],
    )
    violation = ValidationViolation(
        code="OVERLAP",
        message="Time blocks overlap",
        block_ids=[block.id],
        day_of_week=1,
    )
    diff = ScheduleDiffOp(
        op="assign_course",
        description="Assign 高等数学 to Monday slot 1",
        day_of_week=1,
        slot_index=1,
        before=None,
        after={"subject": "高等数学"},
    )
    proposal = SchedulePlanProposal(
        proposal_id="prop-1",
        summary="安排周一第1节高等数学",
        reasoning="匹配大纲优先级",
        diff_ops=[diff],
        proposed_state=state,
        referenced_syllabus_item_ids=[syllabus_item.id],
        repair_attempts=0,
    )
    scope: EditScope = "day_only"

    restored = SchedulePlanProposal.model_validate_json(proposal.model_dump_json())
    assert restored.proposal_id == "prop-1"
    assert restored.proposed_state.weekday_map[1] == "tpl-default"
    assert restored.proposed_state.assignments[0].subject == "高等数学"
    assert log.completion_status == "completed"
    assert violation.code == "OVERLAP"
    assert scope == "day_only"


def test_settings_defaults():
    settings = Settings(_env_file=None)
    assert settings.openai_base_url == "https://api.openai.com/v1"
    assert settings.openai_model == "deepseek-chat"
    assert settings.data_dir == "data"
    assert settings.max_upload_bytes == 20 * 1024 * 1024
    assert settings.max_pdf_pages == 300
    assert settings.cors_origins == ["*"]
    assert get_settings() is not None
    assert get_llm_client() is not None


class _SampleOutput(BaseModel):
    answer: str
    count: int


@pytest.mark.asyncio
async def test_openai_compatible_client_structured_strips_fences_and_tracks_usage():
    mock_response = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(
                    content='```json\n{"answer": "ok", "count": 3}\n```',
                    tool_calls=None,
                )
            )
        ],
        usage=SimpleNamespace(prompt_tokens=120, completion_tokens=30, total_tokens=150),
        model="deepseek-chat",
    )
    mock_sdk = MagicMock()
    mock_sdk.chat.completions.create = AsyncMock(return_value=mock_response)

    client = OpenAICompatibleClient(
        base_url="https://api.example.com/v1",
        api_key="test-key",
        model="deepseek-chat",
        client=mock_sdk,
    )
    result, stats = await client.complete_structured(
        messages=[{"role": "user", "content": "test"}],
        response_model=_SampleOutput,
        temperature=0.1,
    )

    assert result == _SampleOutput(answer="ok", count=3)
    assert isinstance(stats, UsageStats)
    assert stats.prompt_tokens == 120
    assert stats.completion_tokens == 30
    assert stats.total_tokens == 150
    assert stats.latency_ms >= 0.0
    assert stats.model == "deepseek-chat"


@pytest.mark.asyncio
async def test_openai_compatible_client_with_tools():
    mock_tool_call = SimpleNamespace(
        id="call_123",
        function=SimpleNamespace(
            name="update_time_block",
            arguments='{"day_of_week": 3, "duration_min": 25}',
        ),
    )
    mock_response = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(
                    content=None,
                    tool_calls=[mock_tool_call],
                )
            )
        ],
        usage=SimpleNamespace(prompt_tokens=80, completion_tokens=20, total_tokens=100),
        model="gpt-4o-mini",
    )
    mock_sdk = MagicMock()
    mock_sdk.chat.completions.create = AsyncMock(return_value=mock_response)

    client = OpenAICompatibleClient(
        base_url="https://api.example.com/v1",
        api_key="test-key",
        model="gpt-4o-mini",
        client=mock_sdk,
    )
    turn, stats = await client.complete_with_tools(
        messages=[{"role": "user", "content": "把周三早读缩到25分钟"}],
        tools=[{"type": "function", "function": {"name": "update_time_block", "parameters": {}}}],
    )

    assert isinstance(turn, ToolTurnResponse)
    assert turn.content is None
    assert len(turn.tool_calls) == 1
    assert turn.tool_calls[0].id == "call_123"
    assert turn.tool_calls[0].name == "update_time_block"
    assert turn.tool_calls[0].arguments == {"day_of_week": 3, "duration_min": 25}
    assert stats.total_tokens == 100
    assert stats.model == "gpt-4o-mini"


def test_openai_compatible_client_is_configured_and_resolve_effective_llm_client():
    dummy_sdk = MagicMock()
    for unconfigured_key in ("", "   ", "\t\n", "not-configured", "sk-your-api-key-here"):
        c = OpenAICompatibleClient(
            base_url="https://api.example.com/v1",
            api_key=unconfigured_key,
            model="deepseek-chat",
            client=dummy_sdk,
        )
        assert c.is_configured is False
        assert resolve_effective_llm_client(c) is None

    configured = OpenAICompatibleClient(
        base_url="https://api.example.com/v1",
        api_key="  sk-real-secret-123  ",
        model="deepseek-chat",
        client=dummy_sdk,
    )
    assert configured.is_configured is True
    assert resolve_effective_llm_client(configured) is configured
    assert resolve_effective_llm_client(None) is None


@pytest.mark.asyncio
async def test_openai_compatible_client_usage_total_tokens_fallback_and_empty_choices():
    mock_response_none_total = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content='{"answer": "ok", "count": 1}', tool_calls=None)
            )
        ],
        usage=SimpleNamespace(prompt_tokens=45, completion_tokens=15, total_tokens=None),
        model="deepseek-chat",
    )
    mock_response_zero_total = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content="done", tool_calls=[])
            )
        ],
        usage=SimpleNamespace(prompt_tokens=30, completion_tokens=20, total_tokens=0),
        model=None,
    )
    mock_sdk = MagicMock()
    mock_sdk.chat.completions.create = AsyncMock(
        side_effect=[mock_response_none_total, mock_response_zero_total]
    )

    client = OpenAICompatibleClient(
        base_url="https://api.example.com/v1",
        api_key="sk-live",
        model="deepseek-chat",
        client=mock_sdk,
    )
    _, stats1 = await client.complete_structured(
        messages=[{"role": "user", "content": "hi"}],
        response_model=_SampleOutput,
    )
    assert stats1.total_tokens == 60

    _, stats2 = await client.complete_with_tools(
        messages=[{"role": "user", "content": "hi"}],
        tools=[],
    )
    assert stats2.total_tokens == 50
    assert stats2.model == "deepseek-chat"

    mock_sdk_empty = MagicMock()
    mock_sdk_empty.chat.completions.create = AsyncMock(
        return_value=SimpleNamespace(choices=[], usage=None, model="deepseek-chat")
    )
    empty_client = OpenAICompatibleClient(
        base_url="https://api.example.com/v1",
        api_key="sk-live",
        model="deepseek-chat",
        client=mock_sdk_empty,
    )
    with pytest.raises(ValueError, match="empty choices"):
        await empty_client.complete_structured(
            messages=[{"role": "user", "content": "hi"}],
            response_model=_SampleOutput,
        )
    with pytest.raises(ValueError, match="empty choices"):
        await empty_client.complete_with_tools(
            messages=[{"role": "user", "content": "hi"}],
            tools=[],
        )


def test_cached_llm_client_lifecycle_and_cors_allow_credentials(
    monkeypatch: pytest.MonkeyPatch,
):
    import asyncio
    from fastapi.middleware.cors import CORSMiddleware

    asyncio.run(close_cached_llm_client())
    assert get_llm_client is dep_get_llm_client

    first = dep_get_llm_client()
    second = dep_get_llm_client()
    assert first is second

    closed_called = False
    orig_aclose = first.aclose

    async def _spy_aclose() -> None:
        nonlocal closed_called
        closed_called = True
        await orig_aclose()

    monkeypatch.setattr(first, "aclose", _spy_aclose)
    with TestClient(app) as client:
        assert client.get("/api/v1/health").status_code == 200
    assert closed_called is True

    third = dep_get_llm_client()
    assert third is not first
    asyncio.run(close_cached_llm_client())

    # Wildcard CORS origin disables allow_credentials; explicit origin enables it
    cors_mw_default = next(m for m in app.user_middleware if m.cls is CORSMiddleware)
    assert cors_mw_default.kwargs["allow_credentials"] is False

    monkeypatch.setenv("CORS_ORIGINS", '["http://localhost:8081"]')
    get_settings.cache_clear()
    try:
        restricted_app = create_app()
        cors_mw_restricted = next(
            m for m in restricted_app.user_middleware if m.cls is CORSMiddleware
        )
        assert cors_mw_restricted.kwargs["allow_credentials"] is True
    finally:
        get_settings.cache_clear()

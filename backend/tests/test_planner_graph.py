from __future__ import annotations

import json
from typing import Any, TypeVar

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.agents.planner_graph import (
    LLMPlanDraft,
    PlannedAssignment,
    PlannedBlockUpdate,
    PlannedDurationUpdate,
    PlannerResult,
    PlannerStreamEvent,
    execute_schedule_planner,
    run_schedule_planner,
)
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    create_default_schedule_state,
    verify_schedule_state,
)
from app.main import app, get_llm_client
from app.schemas.schedule import (
    SchedulePlanProposal,
    SyllabusItemDTO,
    UsageStats,
)

T = TypeVar("T", bound=BaseModel)


class ScriptedMockLLMClient:
    """Deterministic scripted LLMClient recording every prompt call."""

    def __init__(self, drafts: list[tuple[LLMPlanDraft, UsageStats]]) -> None:
        self._drafts = list(drafts)
        self.calls: list[list[dict[str, Any]]] = []

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        if len(self.calls) >= len(self._drafts):
            raise AssertionError(
                f"Mock LLM called {len(self.calls) + 1} times, only {len(self._drafts)} scripted."
            )
        self.calls.append([dict(m) for m in messages])
        draft, usage = self._drafts[len(self.calls) - 1]
        validated = response_model.model_validate(draft.model_dump())
        return validated, usage

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[Any, UsageStats]:
        raise NotImplementedError("Planner tests only use complete_structured.")


def _parse_sse_frames(raw_text: str) -> list[tuple[str, dict[str, Any]]]:
    frames: list[tuple[str, dict[str, Any]]] = []
    for block in raw_text.strip().split("\n\n"):
        if not block.strip():
            continue
        event_name = ""
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line[len("event:") :].strip()
            elif line.startswith("data:"):
                data_lines.append(line[len("data:") :].strip())
        if event_name and data_lines:
            frames.append((event_name, json.loads("\n".join(data_lines))))
    return frames


@pytest.mark.asyncio
async def test_planner_pass_at_1_completes_without_repairs():
    initial_state = create_default_schedule_state()
    frozen = initial_state.model_copy(deep=True)
    syllabus_items = [
        SyllabusItemDTO(
            id="syl_math_1",
            document_id="doc_1",
            title="第1章 函数与极限",
            subject="高等数学",
            estimated_lessons=2,
            source_ref="第1章 p.1-15",
        )
    ]

    valid_draft = LLMPlanDraft(
        summary="安排周一第1节高等数学并缩短周三早读",
        reasoning="匹配大纲第1章任务并在周三单独调整早读至25分钟",
        time_block_updates=[
            PlannedBlockUpdate(
                day_of_week=3,
                block_id="blk_morning_read",
                start_min=465,
                end_min=490,
                scope="day_only",
            )
        ],
        assignments=[
            PlannedAssignment(
                day_of_week=1,
                slot_index=1,
                subject="高等数学",
                task_detail="第1章 函数与极限",
                source_ref="第1章 p.1-15",
                syllabus_item_id="syl_math_1",
            )
        ],
    )
    mock_llm = ScriptedMockLLMClient(
        [
            (
                valid_draft,
                UsageStats(
                    prompt_tokens=200,
                    completion_tokens=80,
                    total_tokens=280,
                    latency_ms=120.5,
                    model="mock-gpt",
                ),
            )
        ]
    )

    result = await execute_schedule_planner(
        state=initial_state,
        goal="帮我安排第1章高数课程，并把周三早读缩到25分钟",
        syllabus_items=syllabus_items,
        llm_client=mock_llm,
        max_retries=3,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
        target_daily_lessons=8,
    )

    assert isinstance(result, PlannerResult)
    assert result.status == "completed"
    assert result.repair_attempts == 0
    assert result.violations == []
    assert result.proposal is not None
    assert result.proposal.repair_attempts == 0
    assert result.proposal.referenced_syllabus_item_ids == ["syl_math_1"]
    assert result.usage.prompt_tokens == 200
    assert result.usage.completion_tokens == 80
    assert result.usage.total_tokens == 280
    assert len(mock_llm.calls) == 1

    # Original state stays completely untouched; proposed state passes deterministic verifier
    assert initial_state == frozen
    assert (
        verify_schedule_state(
            result.proposal.proposed_state,
            protected_groups=DEFAULT_PROTECTED_GROUPS,
            target_daily_lessons=8,
        )
        == []
    )
    assert result.proposal.proposed_state.weekday_map[3] != "tpl_default_weekday"
    assert result.proposal.proposed_state.weekday_map[1] == "tpl_default_weekday"


@pytest.mark.asyncio
async def test_planner_self_repairs_invalid_slot_index_99():
    initial_state = create_default_schedule_state()

    bad_draft = LLMPlanDraft(
        summary="安排周三不存在的第99节算法",
        reasoning="初次尝试幻觉输出 slot_index=99",
        assignments=[
            PlannedAssignment(
                day_of_week=3,
                slot_index=99,
                subject="算法刷题",
            )
        ],
    )
    fixed_draft = LLMPlanDraft(
        summary="修复为周三第6节算法刷题",
        reasoning="根据校验器提示将槽位修正为有效课时 6",
        assignments=[
            PlannedAssignment(
                day_of_week=3,
                slot_index=6,
                subject="算法刷题",
            )
        ],
    )

    mock_llm = ScriptedMockLLMClient(
        [
            (
                bad_draft,
                UsageStats(
                    prompt_tokens=150,
                    completion_tokens=40,
                    total_tokens=190,
                    latency_ms=80.0,
                    model="mock-gpt",
                ),
            ),
            (
                fixed_draft,
                UsageStats(
                    prompt_tokens=240,
                    completion_tokens=50,
                    total_tokens=290,
                    latency_ms=95.0,
                    model="mock-gpt",
                ),
            ),
        ]
    )

    events: list[PlannerStreamEvent] = []
    async for ev in run_schedule_planner(
        state=initial_state,
        goal="在周三下午安排一节算法刷题",
        syllabus_items=None,
        llm_client=mock_llm,
        max_retries=3,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
        target_daily_lessons=8,
    ):
        events.append(ev)

    assert len(mock_llm.calls) == 2
    # Repair call must include the verifier's structured INVALID_SLOT_INDEX details
    repair_prompt_text = json.dumps(mock_llm.calls[1], ensure_ascii=False)
    assert "INVALID_SLOT_INDEX" in repair_prompt_text
    assert "99" in repair_prompt_text

    stage_names = [e.stage for e in events if e.event == "stage"]
    assert stage_names == ["plan", "verify", "repair", "verify"]

    violation_events = [e for e in events if e.event == "violation"]
    assert len(violation_events) == 1
    assert any(
        v.code == "INVALID_SLOT_INDEX" and v.day_of_week == 3
        for v in violation_events[0].violations
    )

    final_event = events[-1]
    assert final_event.event == "proposal"
    assert final_event.repair_attempts == 1
    assert final_event.proposal is not None
    assert final_event.proposal.repair_attempts == 1
    assert final_event.proposal.proposed_state.assignments[0].slot_index == 6
    assert final_event.usage is not None
    assert final_event.usage.total_tokens == 480


@pytest.mark.asyncio
async def test_planner_halts_cleanly_on_retry_exhaustion():
    """Review Focus #1: 1 initial + 3 repair attempts all invalid -> status='failed', proposal=None."""
    initial_state = create_default_schedule_state()

    drafts = [
        # Attempt 0 (initial plan): morning_read overlaps slot 1
        (
            LLMPlanDraft(
                summary="错误草案0",
                reasoning="早读延长至520导致冲突",
                time_block_updates=[
                    PlannedBlockUpdate(
                        day_of_week=1,
                        block_id="blk_morning_read",
                        start_min=465,
                        end_min=520,
                        scope="template",
                    )
                ],
            ),
            UsageStats(prompt_tokens=100, completion_tokens=20, total_tokens=120, latency_ms=10.0, model="mock"),
        ),
        # Retry 1: invalid slot_index=99
        (
            LLMPlanDraft(
                summary="错误草案1",
                reasoning="非法槽位",
                assignments=[
                    PlannedAssignment(day_of_week=2, slot_index=99, subject="英语")
                ],
            ),
            UsageStats(prompt_tokens=110, completion_tokens=25, total_tokens=135, latency_ms=12.0, model="mock"),
        ),
        # Retry 2: extreme 70m duration overlaps lunch
        (
            LLMPlanDraft(
                summary="错误草案2",
                reasoning="70分钟课时冲突午餐",
                batch_duration_updates=[
                    PlannedDurationUpdate(
                        day_of_week=3,
                        duration_min=70,
                        break_min=10,
                        scope="day_only",
                    )
                ],
            ),
            UsageStats(prompt_tokens=120, completion_tokens=30, total_tokens=150, latency_ms=15.0, model="mock"),
        ),
        # Retry 3: inverted range start_min > end_min
        (
            LLMPlanDraft(
                summary="错误草案3",
                reasoning="倒挂时间区间",
                time_block_updates=[
                    PlannedBlockUpdate(
                        day_of_week=1,
                        block_id="blk_breakfast",
                        start_min=465,
                        end_min=435,
                        scope="template",
                    )
                ],
            ),
            UsageStats(prompt_tokens=130, completion_tokens=35, total_tokens=165, latency_ms=18.0, model="mock"),
        ),
    ]
    mock_llm = ScriptedMockLLMClient(drafts)

    result = await execute_schedule_planner(
        state=initial_state,
        goal="制定高强度排课方案",
        syllabus_items=[],
        llm_client=mock_llm,
        max_retries=3,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
        target_daily_lessons=8,
    )

    assert len(mock_llm.calls) == 4
    assert result.status == "failed"
    assert result.repair_attempts == 3
    assert result.proposal is None
    assert len(result.violations) >= 1
    assert result.violations[0].code == "INVALID_RANGE"
    assert result.usage.total_tokens == 120 + 135 + 150 + 165


def test_post_schedule_generate_sse_endpoint_streams_repair_and_proposal():
    initial_state = create_default_schedule_state()
    mock_llm = ScriptedMockLLMClient(
        [
            (
                LLMPlanDraft(
                    summary="初次排课含无效槽位",
                    reasoning="测试SSE违例事件",
                    assignments=[
                        PlannedAssignment(day_of_week=1, slot_index=99, subject="线性代数")
                    ],
                ),
                UsageStats(prompt_tokens=100, completion_tokens=30, total_tokens=130, latency_ms=40.0, model="mock-sse"),
            ),
            (
                LLMPlanDraft(
                    summary="修复后排课方案",
                    reasoning="安排周一第2节线性代数",
                    assignments=[
                        PlannedAssignment(day_of_week=1, slot_index=2, subject="线性代数")
                    ],
                ),
                UsageStats(prompt_tokens=140, completion_tokens=35, total_tokens=175, latency_ms=50.0, model="mock-sse"),
            ),
        ]
    )

    app.dependency_overrides[get_llm_client] = lambda: mock_llm
    try:
        client = TestClient(app)
        payload = {
            "state": initial_state.model_dump(),
            "goal": "安排周一上午线性代数",
            "syllabus_items": [],
            "protected_groups": sorted(DEFAULT_PROTECTED_GROUPS),
            "target_daily_lessons": 8,
            "max_retries": 3,
        }
        with client.stream("POST", "/api/v1/schedule/generate", json=payload) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            raw_body = response.read().decode("utf-8")
    finally:
        app.dependency_overrides.clear()

    frames = _parse_sse_frames(raw_body)
    event_types = [ev_name for ev_name, _ in frames]
    assert "stage" in event_types
    assert "violation" in event_types
    assert event_types[-1] == "proposal"

    final_payload = frames[-1][1]
    final_event = PlannerStreamEvent.model_validate(final_payload)
    assert final_event.repair_attempts == 1
    assert isinstance(final_event.proposal, SchedulePlanProposal)
    assert final_event.proposal.proposed_state.assignments[0].subject == "线性代数"
    assert final_event.proposal.proposed_state.assignments[0].slot_index == 2
    assert verify_schedule_state(final_event.proposal.proposed_state) == []


def test_post_schedule_generate_sse_endpoint_streams_error_on_exhaustion_and_validates_retries():
    initial_state = create_default_schedule_state()
    bad_draft = (
        LLMPlanDraft(
            summary="始终碰撞的草案",
            reasoning="测试SSE超限错误帧",
            assignments=[
                PlannedAssignment(day_of_week=1, slot_index=1, subject="高数"),
                PlannedAssignment(day_of_week=1, slot_index=1, subject="英语"),
            ],
        ),
        UsageStats(prompt_tokens=60, completion_tokens=20, total_tokens=80, latency_ms=15.0, model="mock-sse"),
    )
    mock_llm = ScriptedMockLLMClient([bad_draft, bad_draft])

    app.dependency_overrides[get_llm_client] = lambda: mock_llm
    try:
        client = TestClient(app)
        invalid_req = {
            "state": initial_state.model_dump(),
            "goal": "测试越界重试上限",
            "max_retries": 4,
        }
        bad_resp = client.post("/api/v1/schedule/generate", json=invalid_req)
        assert bad_resp.status_code == 422

        blank_goal_resp = client.post(
            "/api/v1/schedule/generate",
            json={"state": initial_state.model_dump(), "goal": "   "},
        )
        assert blank_goal_resp.status_code == 422

        bad_target_resp = client.post(
            "/api/v1/schedule/generate",
            json={
                "state": initial_state.model_dump(),
                "goal": "安排课表",
                "target_daily_lessons": 0,
            },
        )
        assert bad_target_resp.status_code == 422

        payload = {
            "state": initial_state.model_dump(),
            "goal": "安排周一上午课程",
            "max_retries": 1,
        }
        with client.stream("POST", "/api/v1/schedule/generate", json=payload) as response:
            assert response.status_code == 200
            raw_body = response.read().decode("utf-8")
    finally:
        app.dependency_overrides.clear()

    frames = _parse_sse_frames(raw_body)
    event_types = [ev_name for ev_name, _ in frames]
    assert event_types[-1] == "error"
    assert "proposal" not in event_types

    error_event = PlannerStreamEvent.model_validate(frames[-1][1])
    assert error_event.stage == "failed"
    assert error_event.repair_attempts == 1
    assert error_event.proposal is None
    assert any(v.code == "OVERLAP" for v in error_event.violations)
    assert error_event.usage is not None
    assert error_event.usage.total_tokens == 160

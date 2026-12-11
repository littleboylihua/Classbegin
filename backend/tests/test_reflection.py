from __future__ import annotations

import json
from typing import Any, TypeVar

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.agents.planner_graph import PlannedBlockUpdate, PlannedDurationUpdate
from app.agents.reflection import (
    LLMReflectionDraft,
    PlannedCourseSwap,
    ReflectionAdjustmentDraft,
    WeeklyReflectionResponse,
    aggregate_attendance_metrics,
    generate_weekly_reflection,
)
from app.dependencies import get_llm_client
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    create_default_schedule_state,
    verify_schedule_state,
)
from app.main import app
from app.schemas.schedule import (
    AttendanceLogDTO,
    ScheduleStateDTO,
    UsageStats,
    WeeklyAssignmentDTO,
)

T = TypeVar("T", bound=BaseModel)


class RecordingMockLLMClient:
    """Mock LLM client that records all prompts and fails if invoked unexpectedly."""

    def __init__(
        self,
        response: LLMReflectionDraft | None = None,
        usage: UsageStats | None = None,
    ) -> None:
        self._response = response
        self._usage = usage or UsageStats(
            prompt_tokens=320,
            completion_tokens=140,
            total_tokens=460,
            latency_ms=85.0,
            model="mock-reflection-model",
        )
        self.calls: list[list[dict[str, Any]]] = []

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        self.calls.append([dict(m) for m in messages])
        if self._response is None:
            raise AssertionError("LLM should not have been called when no response is scripted.")
        validated = response_model.model_validate(self._response.model_dump())
        return validated, self._usage

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[Any, UsageStats]:
        raise NotImplementedError("Reflection tests only use complete_structured.")


def _make_log(
    idx: int,
    *,
    date_str: str = "2026-12-07",
    day_of_week: int = 1,
    slot_index: int = 1,
    subject: str = "高等数学",
    checked_in_at: int | None = 1765069800,
    late_minutes: int = 0,
    completion_status: str = "completed",
    note: str | None = None,
) -> AttendanceLogDTO:
    return AttendanceLogDTO(
        id=f"log_{idx}",
        date_str=date_str,
        day_of_week=day_of_week,
        slot_index=slot_index,
        subject=subject,
        checked_in_at=checked_in_at,
        late_minutes=late_minutes,
        completion_status=completion_status,  # type: ignore[arg-type]
        note=note,
        created_at=1765069800 + idx * 60,
    )


def _build_realistic_state_and_14_logs() -> tuple[ScheduleStateDTO, list[AttendanceLogDTO]]:
    state = create_default_schedule_state()
    state.assignments = [
        WeeklyAssignmentDTO(
            id="asg_mon_1",
            day_of_week=1,
            slot_index=1,
            subject="高等数学",
            task_detail="极限与连续",
            syllabus_item_id="syl_math_1",
        ),
        WeeklyAssignmentDTO(
            id="asg_mon_2",
            day_of_week=1,
            slot_index=2,
            subject="大学英语",
            task_detail="阅读精练",
            syllabus_item_id="syl_eng_1",
        ),
        WeeklyAssignmentDTO(
            id="asg_mon_4",
            day_of_week=1,
            slot_index=4,
            subject="专业课精讲",
            task_detail="操作系统原理",
            syllabus_item_id="syl_cs_1",
        ),
        WeeklyAssignmentDTO(
            id="asg_mon_7",
            day_of_week=1,
            slot_index=7,
            subject="线性代数",
            task_detail="矩阵特征值",
            syllabus_item_id="syl_linalg_1",
        ),
    ]

    logs: list[AttendanceLogDTO] = []
    # Slot 1 (高等数学): 5/5 completed, 4 on-time + 1 late by 6 min
    for day in range(1, 6):
        logs.append(
            _make_log(
                len(logs) + 1,
                date_str=f"2026-12-0{6 + day}" if 6 + day < 10 else f"2026-12-{6 + day}",
                day_of_week=day,
                slot_index=1,
                subject="高等数学",
                checked_in_at=1765070000 + day * 86400,
                late_minutes=6 if day == 3 else 0,
                completion_status="completed",
            )
        )

    # Slot 4 (专业课精讲): missed 4/5 times, 1 completed
    for day in range(1, 6):
        is_completed = day == 2
        logs.append(
            _make_log(
                len(logs) + 1,
                date_str=f"2026-12-0{6 + day}" if 6 + day < 10 else f"2026-12-{6 + day}",
                day_of_week=day,
                slot_index=4,
                subject="专业课精讲",
                checked_in_at=(1765090000 + day * 86400) if is_completed else None,
                late_minutes=10 if is_completed else 0,
                completion_status="completed" if is_completed else "missed",
                note=None if is_completed else "午休后犯困未及时开始",
            )
        )

    # Slot 2 (大学英语): 2 completed
    for day in (1, 2):
        logs.append(
            _make_log(
                len(logs) + 1,
                date_str=f"2026-12-0{6 + day}",
                day_of_week=day,
                slot_index=2,
                subject="大学英语",
                checked_in_at=1765074000 + day * 86400,
                late_minutes=0,
                completion_status="completed",
            )
        )

    # Slot 7 (线性代数): 1 completed, 1 partial
    logs.append(
        _make_log(
            len(logs) + 1,
            date_str="2026-12-07",
            day_of_week=1,
            slot_index=7,
            subject="线性代数",
            checked_in_at=1765110000,
            late_minutes=0,
            completion_status="completed",
        )
    )
    logs.append(
        _make_log(
            len(logs) + 1,
            date_str="2026-12-08",
            day_of_week=2,
            slot_index=7,
            subject="线性代数",
            checked_in_at=1765196400,
            late_minutes=5,
            completion_status="partial",
            note="晚间计算题未写完",
        )
    )
    assert len(logs) == 14
    return state, logs


def test_aggregate_attendance_metrics_empty_logs() -> None:
    metrics = aggregate_attendance_metrics([])
    assert metrics.total_logged == 0
    assert metrics.completed_count == 0
    assert metrics.partial_count == 0
    assert metrics.missed_count == 0
    assert metrics.skipped_count == 0
    assert metrics.on_time_count == 0
    assert metrics.completion_rate == 0.0
    assert metrics.on_time_rate == 0.0
    assert metrics.by_subject == []
    assert metrics.by_slot == []
    assert metrics.worst_slot_index is None
    assert metrics.best_slot_index is None
    assert metrics.overload_subjects == []


def test_aggregate_attendance_metrics_rates_on_time_and_tie_breakers() -> None:
    logs = [
        # Slot 1: 1 completed on-time, 1 partial on-time -> completion_rate=0.5, missed=0
        _make_log(1, slot_index=1, subject="高数", checked_in_at=100, late_minutes=0, completion_status="completed"),
        _make_log(2, slot_index=1, subject="高数", checked_in_at=200, late_minutes=0, completion_status="partial"),
        # Slot 2: checked_in_at=None should NOT count as on_time; 1 completed, 1 skipped -> completion_rate=0.5, missed=0
        _make_log(3, slot_index=2, subject="英语", checked_in_at=None, late_minutes=0, completion_status="completed"),
        _make_log(4, slot_index=2, subject="英语", checked_in_at=300, late_minutes=0, completion_status="skipped"),
        # Slot 4: 1 completed late (8m), 1 missed -> completion_rate=0.5, missed=1 (loses tie-break for worst!)
        _make_log(5, slot_index=4, subject="物理", checked_in_at=400, late_minutes=8, completion_status="completed"),
        _make_log(6, slot_index=4, subject="物理", checked_in_at=None, late_minutes=0, completion_status="missed"),
        # Slot 3: 1 completed on-time, 1 missed -> completion_rate=0.5, missed=1 (lower slot_index=3 vs 4 wins worst tie-break)
        _make_log(7, slot_index=3, subject="化学", checked_in_at=500, late_minutes=0, completion_status="completed"),
        _make_log(8, slot_index=3, subject="化学", checked_in_at=None, late_minutes=0, completion_status="missed"),
        # Overload subject (<0.5 with total >= 2): 0/2 completed
        _make_log(9, slot_index=5, subject="电路", checked_in_at=600, late_minutes=12, completion_status="partial"),
        _make_log(10, slot_index=5, subject="电路", checked_in_at=None, late_minutes=0, completion_status="missed"),
        # Single missed log for 历史 (total=1 < 2) must NOT be marked overload
        _make_log(11, slot_index=6, subject="历史", checked_in_at=None, late_minutes=0, completion_status="missed"),
    ]

    metrics = aggregate_attendance_metrics(logs)
    assert metrics.total_logged == 11
    assert metrics.completed_count == 4
    assert metrics.partial_count == 2
    assert metrics.missed_count == 4
    assert metrics.skipped_count == 1
    # On-time logs: #1 (completed, checked_in, late<=0), #2 (partial, checked_in, late<=0), #7 (completed, checked_in, late<=0)
    # #4 is skipped (excluded), #3 has checked_in_at=None (excluded), #5 & #9 have late_minutes > 0 (excluded)
    assert metrics.on_time_count == 3
    assert metrics.completion_rate == pytest.approx(4 / 11, abs=1e-4)
    assert metrics.on_time_rate == pytest.approx(3 / 11, abs=1e-4)

    # Worst slot: slots 5 and 6 both have 0.0 completion_rate; slot 5 has missed=1, slot 6 has missed=1 -> lowest slot_index=5
    assert metrics.worst_slot_index == 5
    # Best slot: slots 1,2,3,4 all have 0.5 completion_rate and 1 completed -> lowest slot_index=1
    assert metrics.best_slot_index == 1

    assert metrics.overload_subjects == ["电路"]

    slot_map = {s.slot_index: s for s in metrics.by_slot}
    assert slot_map[4].late_count == 1
    assert slot_map[4].avg_late_minutes == 8.0
    assert slot_map[1].late_count == 0
    assert slot_map[1].avg_late_minutes == 0.0


def test_weekly_reflection_endpoint_empty_logs_low_data_guard() -> None:
    """Review Focus #4: logs=[] short-circuits with low_data_mode=True and never calls LLM."""
    mock_llm = RecordingMockLLMClient(response=None)
    app.dependency_overrides[get_llm_client] = lambda: mock_llm
    try:
        client = TestClient(app)
        state = create_default_schedule_state()
        resp = client.post(
            "/api/v1/reflection/weekly",
            json={"logs": [], "state": state.model_dump()},
        )
    finally:
        app.dependency_overrides.clear()

    assert resp.status_code == 200
    body = WeeklyReflectionResponse.model_validate(resp.json())
    assert body.low_data_mode is True
    assert body.metrics.total_logged == 0
    assert body.metrics.completion_rate == 0.0
    assert body.adjustment_proposal is None
    assert body.completed_syllabus_candidates == []
    assert len(body.summary.strip()) > 0
    assert len(body.insights) >= 1
    assert len(body.recommended_actions) >= 1
    assert len(mock_llm.calls) == 0


@pytest.mark.asyncio
async def test_generate_weekly_reflection_under_3_logs_never_calls_llm() -> None:
    """Review Focus #4: 1-2 logs still triggers low_data_mode=True and preserves real counts."""
    state = create_default_schedule_state()
    state.assignments = [
        WeeklyAssignmentDTO(
            id="asg_1",
            day_of_week=1,
            slot_index=1,
            subject="高等数学",
            syllabus_item_id="syl_math_1",
        )
    ]
    logs = [
        _make_log(1, slot_index=1, subject="高等数学", completion_status="completed"),
        _make_log(2, slot_index=2, subject="大学英语", completion_status="partial"),
    ]
    mock_llm = RecordingMockLLMClient(response=None)

    resp = await generate_weekly_reflection(logs, state, mock_llm)
    assert resp.low_data_mode is True
    assert resp.metrics.total_logged == 2
    assert resp.metrics.completed_count == 1
    assert resp.metrics.partial_count == 1
    assert resp.adjustment_proposal is None
    assert resp.completed_syllabus_candidates == []
    assert len(mock_llm.calls) == 0


def test_weekly_reflection_14_logs_afternoon_slump_produces_verified_proposal() -> None:
    state, logs = _build_realistic_state_and_14_logs()
    draft = LLMReflectionDraft(
        summary="本周整体完成率 64.3%，上午第1节表现最佳，但下午第4节（专业课精讲）5次缺勤4次。",
        insights=[
            "第4节（14:00-14:50）处于午休刚结束时段，缺勤率高达 80%，需降低起步摩擦。",
            "高等数学本周5/5全部完成，可考虑推进下一章大纲任务。",
        ],
        recommended_actions=[
            "将周一第4节的「专业课精讲」与精力更稳定的第2节「大学英语」对调，并缩短午后首节时长。",
        ],
        adjustment_draft=ReflectionAdjustmentDraft(
            summary="对调周一第2节与第4节课程，并微调第4节时长至40分钟以缓解午后疲劳",
            reasoning="针对第4节4/5缺勤的午后低谷现象，减轻午后首节认知负荷并转移高难度专业课至上午。",
            course_swaps=[
                PlannedCourseSwap(day_a=1, slot_a=2, day_b=1, slot_b=4),
            ],
            time_block_updates=[
                PlannedBlockUpdate(
                    day_of_week=1,
                    block_id="blk_slot_4",
                    start_min=840,
                    end_min=880,
                    scope="day_only",
                )
            ],
        ),
    )
    mock_llm = RecordingMockLLMClient(response=draft)
    app.dependency_overrides[get_llm_client] = lambda: mock_llm
    try:
        client = TestClient(app)
        resp = client.post(
            "/api/v1/reflection/weekly",
            json={
                "logs": [log.model_dump() for log in logs],
                "state": state.model_dump(),
            },
        )
    finally:
        app.dependency_overrides.clear()

    assert resp.status_code == 200
    body = WeeklyReflectionResponse.model_validate(resp.json())
    assert body.low_data_mode is False
    assert body.metrics.total_logged == 14
    assert body.metrics.worst_slot_index == 4
    assert body.metrics.best_slot_index == 1
    assert "专业课精讲" in body.metrics.overload_subjects
    assert "syl_math_1" in body.completed_syllabus_candidates
    assert "syl_eng_1" in body.completed_syllabus_candidates
    assert "syl_cs_1" not in body.completed_syllabus_candidates

    # Proposal must exist and pass deterministic schedule verification
    assert body.adjustment_proposal is not None
    assert len(body.adjustment_proposal.diff_ops) >= 2
    violations = verify_schedule_state(
        body.adjustment_proposal.proposed_state,
        protected_groups=set(DEFAULT_PROTECTED_GROUPS),
    )
    assert violations == []

    # Verify LLM was called once and received deterministic metrics in prompt
    assert len(mock_llm.calls) == 1
    prompt_payload = json.loads(mock_llm.calls[0][1]["content"])
    assert prompt_payload["attendance_metrics"]["worst_slot_index"] == 4
    assert "专业课精讲" in mock_llm.calls[0][1]["content"]
    assert body.usage.total_tokens == 460


@pytest.mark.asyncio
async def test_generate_weekly_reflection_drops_invalid_adjustment_proposal() -> None:
    """If LLM emits an invalid schedule mutation (overlap / bad slot), safely drop adjustment_proposal."""
    state, logs = _build_realistic_state_and_14_logs()
    invalid_draft = LLMReflectionDraft(
        summary="尝试调整下午第4节，但生成了重叠时间块。",
        insights=["第4节缺勤率过高。"],
        recommended_actions=["适当调整午后课程安排。"],
        adjustment_draft=ReflectionAdjustmentDraft(
            summary="错误的时间块重叠修改",
            reasoning="测试校验拦截",
            time_block_updates=[
                # Overlaps blk_slot_5 (900-950)
                PlannedBlockUpdate(
                    day_of_week=1,
                    block_id="blk_slot_4",
                    start_min=840,
                    end_min=920,
                    scope="template",
                )
            ],
            batch_duration_updates=[
                PlannedDurationUpdate(
                    day_of_week=9,  # invalid day
                    duration_min=45,
                    break_min=10,
                    scope="template",
                )
            ],
        ),
    )
    mock_llm = RecordingMockLLMClient(response=invalid_draft)

    resp = await generate_weekly_reflection(logs, state, mock_llm)
    assert resp.low_data_mode is False
    assert resp.metrics.total_logged == 14
    assert resp.metrics.worst_slot_index == 4
    assert resp.summary == invalid_draft.summary
    assert resp.adjustment_proposal is None


@pytest.mark.asyncio
async def test_reflection_offline_same_best_worst_slot_and_deleted_optional_nap_routine() -> None:
    state = create_default_schedule_state()
    # Delete optional nap routine from state
    state.blocks_by_template_id["tpl_default_weekday"] = [
        b
        for b in state.blocks_by_template_id["tpl_default_weekday"]
        if b.section_group != "nap"
    ]
    state.assignments = [
        WeeklyAssignmentDTO(
            id="asg_mon_1",
            day_of_week=1,
            slot_index=1,
            subject="高等数学",
        ),
        WeeklyAssignmentDTO(
            id="asg_mon_2",
            day_of_week=1,
            slot_index=2,
            subject="大学英语",
        ),
    ]
    # All 3 logs on slot 1 -> best_slot_index == worst_slot_index == 1
    same_slot_logs = [
        _make_log(1, date_str="2026-12-07", day_of_week=1, slot_index=1, completion_status="completed"),
        _make_log(2, date_str="2026-12-08", day_of_week=2, slot_index=1, completion_status="completed"),
        _make_log(3, date_str="2026-12-09", day_of_week=3, slot_index=1, completion_status="missed", checked_in_at=None),
    ]

    offline_resp = await generate_weekly_reflection(same_slot_logs, state, llm_client=None)
    assert offline_resp.metrics.best_slot_index == 1
    assert offline_resp.metrics.worst_slot_index == 1
    assert not any("表现最佳节次为第 1 节，需重点关注第 1 节" in ins for ins in offline_resp.insights)

    # With optional nap deleted, a valid swap proposal must still pass verification and be returned
    draft = LLMReflectionDraft(
        summary="优化周一课程顺序",
        insights=["已汇总本周打卡记录。"],
        recommended_actions=["对调周一第1节与第2节。"],
        adjustment_draft=ReflectionAdjustmentDraft(
            summary="对调第1节和第2节",
            reasoning="调整节奏",
            course_swaps=[PlannedCourseSwap(day_a=1, slot_a=1, day_b=1, slot_b=2)],
        ),
    )
    mock_llm = RecordingMockLLMClient(response=draft)
    online_resp = await generate_weekly_reflection(same_slot_logs, state, llm_client=mock_llm)
    assert online_resp.adjustment_proposal is not None
    assert len(online_resp.adjustment_proposal.diff_ops) == 1

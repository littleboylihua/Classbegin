"""Deterministic attendance aggregation and weekly self-discipline reflection agent."""

from __future__ import annotations

import json
from collections import defaultdict
from typing import Any

from pydantic import BaseModel, Field

from app.agents.planner_graph import (
    PlannedAssignment,
    PlannedBlockUpdate,
    PlannedClearSlot,
    PlannedDurationUpdate,
)
from app.engine.sandbox import ScheduleSandbox
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    ScheduleValidationError,
    verify_schedule_state,
)
from app.llm.client import LLMClient
from app.schemas.schedule import (
    AttendanceLogDTO,
    SchedulePlanProposal,
    ScheduleStateDTO,
    UsageStats,
)

LOW_DATA_MIN_LOGS = 3
SYLLABUS_COMPLETION_THRESHOLD = 0.8
OVERLOAD_MIN_LESSONS = 2
OVERLOAD_COMPLETION_THRESHOLD = 0.5


class SubjectMetricDTO(BaseModel):
    """Aggregated weekly attendance statistics for a single subject."""

    subject: str
    total: int
    completed: int
    partial: int
    missed: int
    skipped: int
    completion_rate: float


class SlotMetricDTO(BaseModel):
    """Aggregated weekly attendance statistics for a single daily class slot."""

    slot_index: int
    total: int
    completed: int
    missed: int
    late_count: int
    avg_late_minutes: float
    completion_rate: float


class AttendanceMetricsDTO(BaseModel):
    """Deterministic weekly attendance roll-up across subjects and class slots."""

    total_logged: int
    completed_count: int
    partial_count: int
    missed_count: int
    skipped_count: int
    on_time_count: int
    completion_rate: float
    on_time_rate: float
    by_subject: list[SubjectMetricDTO]
    by_slot: list[SlotMetricDTO]
    worst_slot_index: int | None
    best_slot_index: int | None
    overload_subjects: list[str]


class PlannedCourseSwap(BaseModel):
    """Course swap between two slots proposed by the reflection agent."""

    day_a: int
    slot_a: int
    day_b: int
    slot_b: int


class ReflectionAdjustmentDraft(BaseModel):
    """Optional schedule tweak draft emitted by the reflection LLM for sandbox verification."""

    summary: str
    reasoning: str
    time_block_updates: list[PlannedBlockUpdate] = Field(default_factory=list)
    batch_duration_updates: list[PlannedDurationUpdate] = Field(default_factory=list)
    course_swaps: list[PlannedCourseSwap] = Field(default_factory=list)
    assignments: list[PlannedAssignment] = Field(default_factory=list)
    clear_slots: list[PlannedClearSlot] = Field(default_factory=list)


class LLMReflectionDraft(BaseModel):
    """Structured LLM reflection response before deterministic proposal verification."""

    summary: str
    insights: list[str] = Field(default_factory=list)
    recommended_actions: list[str] = Field(default_factory=list)
    adjustment_draft: ReflectionAdjustmentDraft | None = None


class WeeklyReflectionResponse(BaseModel):
    """Final weekly reflection payload returned to mobile clients."""

    low_data_mode: bool
    metrics: AttendanceMetricsDTO
    summary: str
    insights: list[str]
    recommended_actions: list[str]
    adjustment_proposal: SchedulePlanProposal | None = None
    completed_syllabus_candidates: list[str] = Field(default_factory=list)
    usage: UsageStats = Field(default_factory=UsageStats)


def _is_on_time(log: AttendanceLogDTO) -> bool:
    """Match mobile's exact on-time check-in rule."""
    return (
        log.checked_in_at is not None
        and log.late_minutes <= 0
        and log.completion_status not in ("missed", "skipped")
    )


def _round_rate(numerator: int, denominator: int) -> float:
    if denominator <= 0:
        return 0.0
    return round(numerator / denominator, 4)


def aggregate_attendance_metrics(logs: list[AttendanceLogDTO]) -> AttendanceMetricsDTO:
    """Deterministically compute overall, per-subject, and per-slot attendance metrics."""
    total_logged = len(logs)
    completed_count = 0
    partial_count = 0
    missed_count = 0
    skipped_count = 0
    on_time_count = 0

    subject_buckets: dict[str, dict[str, int]] = defaultdict(
        lambda: {"total": 0, "completed": 0, "partial": 0, "missed": 0, "skipped": 0}
    )
    slot_buckets: dict[int, dict[str, int]] = defaultdict(
        lambda: {
            "total": 0,
            "completed": 0,
            "missed": 0,
            "late_count": 0,
            "late_minutes_sum": 0,
        }
    )

    for log in logs:
        status = log.completion_status
        if status == "completed":
            completed_count += 1
        elif status == "partial":
            partial_count += 1
        elif status == "missed":
            missed_count += 1
        elif status == "skipped":
            skipped_count += 1

        if _is_on_time(log):
            on_time_count += 1

        subj_stats = subject_buckets[log.subject]
        subj_stats["total"] += 1
        subj_stats[status] += 1

        slot_stats = slot_buckets[log.slot_index]
        slot_stats["total"] += 1
        if status == "completed":
            slot_stats["completed"] += 1
        elif status == "missed":
            slot_stats["missed"] += 1
        if log.late_minutes > 0 and status not in ("missed", "skipped"):
            slot_stats["late_count"] += 1
            slot_stats["late_minutes_sum"] += log.late_minutes

    by_subject = [
        SubjectMetricDTO(
            subject=subject,
            total=counts["total"],
            completed=counts["completed"],
            partial=counts["partial"],
            missed=counts["missed"],
            skipped=counts["skipped"],
            completion_rate=_round_rate(counts["completed"], counts["total"]),
        )
        for subject, counts in subject_buckets.items()
    ]
    by_subject.sort(key=lambda s: (s.completion_rate, -s.total, s.subject))

    by_slot = [
        SlotMetricDTO(
            slot_index=slot_index,
            total=counts["total"],
            completed=counts["completed"],
            missed=counts["missed"],
            late_count=counts["late_count"],
            avg_late_minutes=(
                round(counts["late_minutes_sum"] / counts["late_count"], 2)
                if counts["late_count"] > 0
                else 0.0
            ),
            completion_rate=_round_rate(counts["completed"], counts["total"]),
        )
        for slot_index, counts in sorted(slot_buckets.items())
    ]

    worst_slot_index: int | None = None
    best_slot_index: int | None = None
    if by_slot:
        worst_slot_index = min(
            by_slot,
            key=lambda s: (s.completion_rate, -s.missed, s.slot_index),
        ).slot_index
        best_slot_index = min(
            by_slot,
            key=lambda s: (-s.completion_rate, -s.completed, s.slot_index),
        ).slot_index

    overload_subjects = [
        s.subject
        for s in by_subject
        if s.total >= OVERLOAD_MIN_LESSONS
        and s.completion_rate < OVERLOAD_COMPLETION_THRESHOLD
    ]

    return AttendanceMetricsDTO(
        total_logged=total_logged,
        completed_count=completed_count,
        partial_count=partial_count,
        missed_count=missed_count,
        skipped_count=skipped_count,
        on_time_count=on_time_count,
        completion_rate=_round_rate(completed_count, total_logged),
        on_time_rate=_round_rate(on_time_count, total_logged),
        by_subject=by_subject,
        by_slot=by_slot,
        worst_slot_index=worst_slot_index,
        best_slot_index=best_slot_index,
        overload_subjects=overload_subjects,
    )


def _build_low_data_response(metrics: AttendanceMetricsDTO) -> WeeklyReflectionResponse:
    logged = metrics.total_logged
    if logged == 0:
        summary = "本周暂无课堂打卡记录，请先坚持在「今日教室」签到打卡，积累至少 3 节（约 3 天）有效记录后再生成个性化周报与课表微调建议。"
    else:
        summary = (
            f"本周目前仅记录 {logged} 节打卡（完成 {metrics.completed_count} 节），样本量偏少，"
            "暂不自动调整下周课表；建议继续累计至少 3 次以上打卡记录后再做针对性优化。"
        )
    return WeeklyReflectionResponse(
        low_data_mode=True,
        metrics=metrics,
        summary=summary,
        insights=[
            f"当前有效打卡样本为 {logged} 条（低于 {LOW_DATA_MIN_LOGS} 条最小分析阈值），暂不做统计学归因。",
            "保持固定时段准时入座有助于系统更准确地识别你的高效时段与低谷时段。",
        ],
        recommended_actions=[
            "先连续坚持 3 天以上课堂签到与课后完成度记录。",
            "若某节次未开始或被临时打断，可在打卡备注中写明原因，方便下周复盘定位。",
        ],
        adjustment_proposal=None,
        completed_syllabus_candidates=[],
        usage=UsageStats(),
    )


def _find_completed_syllabus_candidates(
    metrics: AttendanceMetricsDTO,
    state: ScheduleStateDTO,
) -> list[str]:
    strong_subjects = {
        s.subject
        for s in metrics.by_subject
        if s.completion_rate >= SYLLABUS_COMPLETION_THRESHOLD
    }
    candidates: list[str] = []
    seen: set[str] = set()
    for assignment in state.assignments:
        if (
            assignment.syllabus_item_id is not None
            and assignment.subject in strong_subjects
            and assignment.syllabus_item_id not in seen
        ):
            seen.add(assignment.syllabus_item_id)
            candidates.append(assignment.syllabus_item_id)
    return candidates


def _build_reflection_messages(
    metrics: AttendanceMetricsDTO,
    logs: list[AttendanceLogDTO],
    state: ScheduleStateDTO,
) -> list[dict[str, Any]]:
    notes = [
        {
            "date_str": log.date_str,
            "day_of_week": log.day_of_week,
            "slot_index": log.slot_index,
            "subject": log.subject,
            "completion_status": log.completion_status,
            "late_minutes": log.late_minutes,
            "note": log.note,
        }
        for log in logs
        if log.note and log.note.strip()
    ]
    payload = {
        "attendance_metrics": metrics.model_dump(),
        "check_in_notes": notes,
        "current_schedule": ScheduleSandbox(state).inspect_schedule(),
    }
    return [
        {
            "role": "system",
            "content": (
                "You are ClassBegin's self-discipline reflection coach. "
                "Analyze the pre-computed attendance_metrics and check_in_notes honestly without inventing numbers. "
                "Respond in concise, encouraging Chinese. "
                "If a clear bottleneck exists (e.g., an afternoon slump slot or overloaded subject), you may propose "
                "a minimal, realistic ReflectionAdjustmentDraft (course swaps, slot reassignments, or time block tweaks) "
                "preserving all protected routines (wakeup, breakfast, lunch, nap, dinner)."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(payload, ensure_ascii=False, indent=2),
        },
    ]


def _has_adjustment_mutations(draft: ReflectionAdjustmentDraft) -> bool:
    return bool(
        draft.time_block_updates
        or draft.batch_duration_updates
        or draft.course_swaps
        or draft.assignments
        or draft.clear_slots
    )


def _apply_adjustment_draft(
    state: ScheduleStateDTO,
    adjustment: ReflectionAdjustmentDraft | None,
) -> SchedulePlanProposal | None:
    if adjustment is None or not _has_adjustment_mutations(adjustment):
        return None

    present_groups = {
        block.section_group
        for blocks in state.blocks_by_template_id.values()
        for block in blocks
    }
    protected = set(DEFAULT_PROTECTED_GROUPS) & present_groups
    sandbox = ScheduleSandbox(state)
    try:
        for upd in adjustment.time_block_updates:
            sandbox.update_time_block(
                day_of_week=upd.day_of_week,
                block_id=upd.block_id,
                start_min=upd.start_min,
                end_min=upd.end_min,
                scope=upd.scope,
                bell_enabled=upd.bell_enabled,
            )
        for upd in adjustment.batch_duration_updates:
            sandbox.batch_update_class_duration(
                day_of_week=upd.day_of_week,
                duration_min=upd.duration_min,
                break_min=upd.break_min,
                scope=upd.scope,
            )
        for clr in adjustment.clear_slots:
            sandbox.clear_slot(
                day_of_week=clr.day_of_week,
                slot_index=clr.slot_index,
            )
        for swap in adjustment.course_swaps:
            sandbox.swap_courses(
                day_a=swap.day_a,
                slot_a=swap.slot_a,
                day_b=swap.day_b,
                slot_b=swap.slot_b,
            )
        seen_assignment_slots: set[tuple[int, int]] = set()
        for asg in adjustment.assignments:
            slot_key = (asg.day_of_week, asg.slot_index)
            if slot_key in seen_assignment_slots:
                return None
            seen_assignment_slots.add(slot_key)
            sandbox.assign_course(
                day_of_week=asg.day_of_week,
                slot_index=asg.slot_index,
                subject=asg.subject,
                task_detail=asg.task_detail,
                source_ref=asg.source_ref,
                syllabus_item_id=asg.syllabus_item_id,
                color_hex=asg.color_hex,
            )

        violations = verify_schedule_state(
            sandbox.get_state(),
            protected_groups=protected,
        )
        if violations:
            return None

        return sandbox.build_proposal(
            summary=adjustment.summary,
            reasoning=adjustment.reasoning,
            protected_groups=protected,
        )
    except (ValueError, ScheduleValidationError):
        return None


async def generate_weekly_reflection(
    logs: list[AttendanceLogDTO],
    state: ScheduleStateDTO,
    llm_client: LLMClient | None,
) -> WeeklyReflectionResponse:
    """Aggregate attendance logs deterministically and synthesize an optional verified adjustment."""
    metrics = aggregate_attendance_metrics(logs)
    if len(logs) < LOW_DATA_MIN_LOGS:
        return _build_low_data_response(metrics)

    completed_candidates = _find_completed_syllabus_candidates(metrics, state)

    if llm_client is None:
        return WeeklyReflectionResponse(
            low_data_mode=False,
            metrics=metrics,
            summary=(
                f"本周共记录 {metrics.total_logged} 节课，整体完成率 "
                f"{round(metrics.completion_rate * 100)}%，准点率 {round(metrics.on_time_rate * 100)}%。"
            ),
            insights=[
                f"表现最佳节次为第 {metrics.best_slot_index} 节，需重点关注第 {metrics.worst_slot_index} 节。"
                if (
                    metrics.worst_slot_index is not None
                    and metrics.best_slot_index is not None
                    and metrics.best_slot_index != metrics.worst_slot_index
                )
                else "已完成本周基础出勤数据汇总。"
            ],
            recommended_actions=[
                "优先把高难度科目安排在完成率最高的黄金时段。",
            ],
            adjustment_proposal=None,
            completed_syllabus_candidates=completed_candidates,
            usage=UsageStats(),
        )

    messages = _build_reflection_messages(metrics, logs, state)
    draft, usage = await llm_client.complete_structured(messages, LLMReflectionDraft)
    adjustment_proposal = _apply_adjustment_draft(state, draft.adjustment_draft)

    return WeeklyReflectionResponse(
        low_data_mode=False,
        metrics=metrics,
        summary=draft.summary,
        insights=draft.insights,
        recommended_actions=draft.recommended_actions,
        adjustment_proposal=adjustment_proposal,
        completed_syllabus_candidates=completed_candidates,
        usage=usage,
    )

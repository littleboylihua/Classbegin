"""LangGraph Plan -> Verify -> Repair schedule planner with deterministic safety gate."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any, Literal, TypedDict

from langgraph.graph import END, START, StateGraph
from pydantic import BaseModel, Field

from app.engine.sandbox import ScheduleSandbox
from app.engine.verifier import (
    MINUTES_PER_DAY,
    _is_strict_int,
    verify_schedule_state,
)
from app.llm.client import LLMClient
from app.schemas.schedule import (
    EditScope,
    SchedulePlanProposal,
    ScheduleStateDTO,
    SyllabusItemDTO,
    UsageStats,
    ValidationViolation,
    ValidationViolationCode,
)


class PlannedBlockUpdate(BaseModel):
    """Single time-block mutation proposed by the planner LLM."""

    day_of_week: int
    block_id: str
    start_min: int
    end_min: int
    scope: EditScope = "template"
    bell_enabled: bool | None = None


class PlannedDurationUpdate(BaseModel):
    """Batch class-duration & break cascade proposed by the planner LLM."""

    day_of_week: int
    duration_min: int
    break_min: int
    scope: EditScope = "template"


class PlannedAssignment(BaseModel):
    """Single course slot assignment proposed by the planner LLM."""

    day_of_week: int
    slot_index: int
    subject: str
    task_detail: str | None = None
    source_ref: str | None = None
    syllabus_item_id: str | None = None
    color_hex: str = "#2563EB"


class PlannedClearSlot(BaseModel):
    """Single slot clearance proposed by the planner LLM."""

    day_of_week: int
    slot_index: int


class LLMPlanDraft(BaseModel):
    """Unconstrained structured LLM plan draft validated later by the deterministic verifier."""

    summary: str
    reasoning: str
    time_block_updates: list[PlannedBlockUpdate] = Field(default_factory=list)
    batch_duration_updates: list[PlannedDurationUpdate] = Field(default_factory=list)
    assignments: list[PlannedAssignment] = Field(default_factory=list)
    clear_slots: list[PlannedClearSlot] = Field(default_factory=list)


class PlannerStreamEvent(BaseModel):
    """SSE-ready progress, violation, proposal, or terminal error event."""

    event: Literal["stage", "violation", "proposal", "error"]
    stage: str | None = None
    repair_attempts: int = 0
    violations: list[ValidationViolation] = Field(default_factory=list)
    proposal: SchedulePlanProposal | None = None
    message: str | None = None
    usage: UsageStats | None = None


class PlannerResult(BaseModel):
    """Final materialized result from executing the planner workflow."""

    status: Literal["completed", "failed"]
    repair_attempts: int = 0
    violations: list[ValidationViolation] = Field(default_factory=list)
    proposal: SchedulePlanProposal | None = None
    usage: UsageStats = Field(default_factory=UsageStats)


class PlannerGraphState(TypedDict):
    """LangGraph state dictionary passed across plan -> verify -> repair nodes."""

    initial_state: ScheduleStateDTO
    goal: str
    syllabus_items: list[SyllabusItemDTO]
    protected_groups: set[str] | frozenset[str] | None
    target_daily_lessons: int | None
    max_retries: int
    messages: list[dict[str, Any]]
    draft: LLMPlanDraft | None
    repair_attempts: int
    violations: list[ValidationViolation]
    proposal: SchedulePlanProposal | None
    status: Literal["running", "completed", "failed"]
    usage: UsageStats
    error_message: str | None


def _safe_day_of_week(day: int) -> int | None:
    return day if _is_strict_int(day) and 1 <= day <= 7 else None


def _merge_usage(acc: UsageStats, step: UsageStats) -> UsageStats:
    step_total = step.total_tokens or (step.prompt_tokens + step.completion_tokens)
    return UsageStats(
        prompt_tokens=acc.prompt_tokens + step.prompt_tokens,
        completion_tokens=acc.completion_tokens + step.completion_tokens,
        total_tokens=acc.total_tokens + step_total,
        latency_ms=round(acc.latency_ms + step.latency_ms, 2),
        model=step.model or acc.model,
    )


def _build_initial_messages(
    initial_state: ScheduleStateDTO,
    goal: str,
    syllabus_items: list[SyllabusItemDTO],
    protected_groups: set[str] | frozenset[str] | None,
    target_daily_lessons: int | None,
) -> list[dict[str, Any]]:
    snapshot = ScheduleSandbox(initial_state).inspect_schedule()
    constraints = {
        "protected_groups": sorted(protected_groups) if protected_groups is not None else None,
        "target_daily_lessons": target_daily_lessons,
        "rules": [
            "day_of_week must be an integer in 1..7 (1=Mon, 7=Sun).",
            "Time blocks must satisfy 0 <= start_min < end_min <= 1440 with zero overlaps in any template.",
            "assignments and clear_slots must reference existing class_slot slot_index values for that day's template.",
            "Use scope='day_only' when modifying only a specific weekday on a shared template; use scope='template' to update all days sharing that template.",
            "Preserve all protected_groups routines and target_daily_lessons class_slot counts when configured.",
        ],
    }
    user_payload: dict[str, Any] = {
        "goal": goal,
        "constraints": constraints,
        "current_schedule": snapshot,
        "syllabus_items": [item.model_dump() for item in syllabus_items],
    }
    return [
        {
            "role": "system",
            "content": (
                "You are ClassBegin's deterministic-safe AI schedule planner. "
                "Generate a structured LLMPlanDraft containing only valid edits needed to fulfill the user's goal. "
                "Reference syllabus_item_id and source_ref accurately when scheduling syllabus items."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(user_payload, ensure_ascii=False, indent=2),
        },
    ]


def _build_repair_user_message(violations: list[ValidationViolation]) -> dict[str, Any]:
    violations_json = json.dumps(
        [v.model_dump() for v in violations],
        ensure_ascii=False,
        indent=2,
    )
    return {
        "role": "user",
        "content": (
            "Your previous LLMPlanDraft failed deterministic verification with the following violations:\n"
            f"{violations_json}\n\n"
            "Return a complete, corrected LLMPlanDraft from the original schedule that resolves EVERY violation "
            "while still satisfying the user's goal."
        ),
    }


def _slot_error_code(exc: ValueError) -> ValidationViolationCode:
    """Classify sandbox assignment/clear errors into deterministic violation codes."""
    return "MISSING_TEMPLATE" if "template" in str(exc).lower() else "INVALID_SLOT_INDEX"


def _apply_block_updates(
    sandbox: ScheduleSandbox, draft: LLMPlanDraft
) -> list[ValidationViolation]:
    violations: list[ValidationViolation] = []
    for upd in draft.time_block_updates:
        day = _safe_day_of_week(upd.day_of_week)
        try:
            sandbox.update_time_block(
                day_of_week=upd.day_of_week,
                block_id=upd.block_id,
                start_min=upd.start_min,
                end_min=upd.end_min,
                scope=upd.scope,
                bell_enabled=upd.bell_enabled,
            )
        except ValueError as exc:
            is_invalid_range = (
                day is not None
                and (
                    not _is_strict_int(upd.start_min)
                    or not _is_strict_int(upd.end_min)
                    or not (0 <= upd.start_min < upd.end_min <= MINUTES_PER_DAY)
                )
            )
            code: ValidationViolationCode = (
                "INVALID_RANGE" if is_invalid_range else "MISSING_TEMPLATE"
            )
            violations.append(
                ValidationViolation(
                    code=code,
                    message=str(exc),
                    block_ids=[upd.block_id],
                    day_of_week=day,
                )
            )

    for upd in draft.batch_duration_updates:
        day = _safe_day_of_week(upd.day_of_week)
        try:
            sandbox.batch_update_class_duration(
                day_of_week=upd.day_of_week,
                duration_min=upd.duration_min,
                break_min=upd.break_min,
                scope=upd.scope,
            )
        except ValueError as exc:
            code = (
                "MISSING_TEMPLATE"
                if day is None or "template" in str(exc).lower()
                else "INVALID_RANGE"
            )
            violations.append(
                ValidationViolation(
                    code=code,
                    message=str(exc),
                    block_ids=[],
                    day_of_week=day,
                )
            )
    return violations


def _apply_slot_mutations(
    sandbox: ScheduleSandbox, draft: LLMPlanDraft
) -> list[ValidationViolation]:
    violations: list[ValidationViolation] = []
    for clr in draft.clear_slots:
        day = _safe_day_of_week(clr.day_of_week)
        try:
            sandbox.clear_slot(
                day_of_week=clr.day_of_week,
                slot_index=clr.slot_index,
            )
        except ValueError as exc:
            violations.append(
                ValidationViolation(
                    code=_slot_error_code(exc),
                    message=str(exc),
                    block_ids=[],
                    day_of_week=day,
                )
            )

    seen_draft_slots: set[tuple[int, int]] = set()
    for asg in draft.assignments:
        day = _safe_day_of_week(asg.day_of_week)
        if (
            day is not None
            and _is_strict_int(asg.slot_index)
            and (day, asg.slot_index) in seen_draft_slots
        ):
            violations.append(
                ValidationViolation(
                    code="OVERLAP",
                    message=(
                        f"Duplicate assignment in draft for day {day}, "
                        f"slot_index {asg.slot_index}."
                    ),
                    block_ids=[],
                    day_of_week=day,
                )
            )
            continue

        try:
            sandbox.assign_course(
                day_of_week=asg.day_of_week,
                slot_index=asg.slot_index,
                subject=asg.subject,
                task_detail=asg.task_detail,
                source_ref=asg.source_ref,
                syllabus_item_id=asg.syllabus_item_id,
                color_hex=asg.color_hex,
            )
            if day is not None and _is_strict_int(asg.slot_index):
                seen_draft_slots.add((day, asg.slot_index))
        except ValueError as exc:
            violations.append(
                ValidationViolation(
                    code=_slot_error_code(exc),
                    message=str(exc),
                    block_ids=[],
                    day_of_week=day,
                )
            )
    return violations


def _verify_draft(
    initial_state: ScheduleStateDTO,
    draft: LLMPlanDraft,
    repair_attempts: int,
    protected_groups: set[str] | frozenset[str] | None,
    target_daily_lessons: int | None,
) -> tuple[list[ValidationViolation], SchedulePlanProposal | None]:
    sandbox = ScheduleSandbox(initial_state)
    apply_violations = [
        *_apply_block_updates(sandbox, draft),
        *_apply_slot_mutations(sandbox, draft),
    ]
    state_violations = verify_schedule_state(
        sandbox.get_state(),
        protected_groups=protected_groups,
        target_daily_lessons=target_daily_lessons,
    )
    all_violations = [*apply_violations, *state_violations]
    if all_violations:
        return all_violations, None

    proposal = sandbox.build_proposal(
        summary=draft.summary,
        reasoning=draft.reasoning,
        repair_attempts=repair_attempts,
        protected_groups=protected_groups,
        target_daily_lessons=target_daily_lessons,
    )
    return [], proposal


def build_planner_graph(llm_client: LLMClient) -> Any:
    """Build and compile the LangGraph Plan -> Verify -> Repair state machine."""

    async def plan_node(state: PlannerGraphState) -> dict[str, Any]:
        messages = _build_initial_messages(
            initial_state=state["initial_state"],
            goal=state["goal"],
            syllabus_items=state["syllabus_items"],
            protected_groups=state["protected_groups"],
            target_daily_lessons=state["target_daily_lessons"],
        )
        draft, step_usage = await llm_client.complete_structured(messages, LLMPlanDraft)
        return {
            "messages": messages,
            "draft": draft,
            "usage": _merge_usage(state["usage"], step_usage),
        }

    def verify_node(state: PlannerGraphState) -> dict[str, Any]:
        draft = state["draft"]
        if draft is None:
            violations = [
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message="Planner produced no draft to verify.",
                )
            ]
            return {"violations": violations, "proposal": None, "status": "running"}

        violations, proposal = _verify_draft(
            initial_state=state["initial_state"],
            draft=draft,
            repair_attempts=state["repair_attempts"],
            protected_groups=state["protected_groups"],
            target_daily_lessons=state["target_daily_lessons"],
        )
        if not violations and proposal is not None:
            return {
                "violations": [],
                "proposal": proposal,
                "status": "completed",
                "error_message": None,
            }
        return {
            "violations": violations,
            "proposal": None,
            "status": "running",
        }

    async def repair_node(state: PlannerGraphState) -> dict[str, Any]:
        next_attempt = state["repair_attempts"] + 1
        updated_messages = list(state["messages"])
        if state["draft"] is not None:
            updated_messages.append(
                {"role": "assistant", "content": state["draft"].model_dump_json()}
            )
        updated_messages.append(_build_repair_user_message(state["violations"]))

        draft, step_usage = await llm_client.complete_structured(
            updated_messages, LLMPlanDraft
        )
        return {
            "messages": updated_messages,
            "draft": draft,
            "repair_attempts": next_attempt,
            "usage": _merge_usage(state["usage"], step_usage),
        }

    def finalize_failed_node(state: PlannerGraphState) -> dict[str, Any]:
        details = "; ".join(f"[{v.code}] {v.message}" for v in state["violations"])
        return {
            "status": "failed",
            "proposal": None,
            "error_message": (
                f"Schedule planning failed after {state['repair_attempts']} repair attempt(s): {details}"
            ),
        }

    def route_after_verify(
        state: PlannerGraphState,
    ) -> Literal["valid", "repair", "exhausted"]:
        if not state["violations"] and state["proposal"] is not None:
            return "valid"
        if state["repair_attempts"] < state["max_retries"]:
            return "repair"
        return "exhausted"

    builder = StateGraph(PlannerGraphState)
    builder.add_node("plan", plan_node)
    builder.add_node("verify", verify_node)
    builder.add_node("repair", repair_node)
    builder.add_node("finalize_failed", finalize_failed_node)

    builder.add_edge(START, "plan")
    builder.add_edge("plan", "verify")
    builder.add_conditional_edges(
        "verify",
        route_after_verify,
        {
            "valid": END,
            "repair": "repair",
            "exhausted": "finalize_failed",
        },
    )
    builder.add_edge("repair", "verify")
    builder.add_edge("finalize_failed", END)

    return builder.compile()


async def run_schedule_planner(
    state: ScheduleStateDTO,
    goal: str,
    syllabus_items: list[SyllabusItemDTO] | None,
    llm_client: LLMClient,
    max_retries: int = 3,
    *,
    protected_groups: set[str] | frozenset[str] | None = None,
    target_daily_lessons: int | None = None,
) -> AsyncIterator[PlannerStreamEvent]:
    """Stream LangGraph Plan -> Verify -> Repair execution events ending in proposal or error."""
    if max_retries < 0:
        raise ValueError(f"max_retries must be >= 0, got {max_retries}.")

    graph = build_planner_graph(llm_client)
    current_state: PlannerGraphState = {
        "initial_state": state.model_copy(deep=True),
        "goal": goal,
        "syllabus_items": [item.model_copy(deep=True) for item in (syllabus_items or [])],
        "protected_groups": set(protected_groups) if protected_groups is not None else None,
        "target_daily_lessons": target_daily_lessons,
        "max_retries": max_retries,
        "messages": [],
        "draft": None,
        "repair_attempts": 0,
        "violations": [],
        "proposal": None,
        "status": "running",
        "usage": UsageStats(),
        "error_message": None,
    }

    try:
        async for update in graph.astream(
            current_state,
            config={"recursion_limit": max(25, (max_retries + 2) * 4)},
            stream_mode="updates",
        ):
            for node_name, delta in update.items():
                current_state.update(delta)
                usage = current_state["usage"]
                retries = current_state["repair_attempts"]
                if node_name == "plan":
                    yield PlannerStreamEvent(
                        event="stage",
                        stage="plan",
                        repair_attempts=retries,
                        message="已生成初始排课方案，准备执行确定性规则校验",
                        usage=usage,
                    )
                elif node_name == "verify":
                    violations = current_state["violations"]
                    yield PlannerStreamEvent(
                        event="stage",
                        stage="verify",
                        repair_attempts=retries,
                        message=(
                            "确定性规则校验通过"
                            if not violations
                            else f"校验发现 {len(violations)} 项硬约束冲突"
                        ),
                        usage=usage,
                    )
                    if violations:
                        yield PlannerStreamEvent(
                            event="violation",
                            stage="verify",
                            repair_attempts=retries,
                            violations=violations,
                            message=violations[0].message,
                            usage=usage,
                        )
                elif node_name == "repair":
                    yield PlannerStreamEvent(
                        event="stage",
                        stage="repair",
                        repair_attempts=retries,
                        message=f"正在执行第 {retries} 次冲突自修复",
                        usage=usage,
                    )
    except AssertionError:
        raise
    except Exception as exc:
        yield PlannerStreamEvent(
            event="error",
            stage="failed",
            repair_attempts=current_state["repair_attempts"],
            violations=current_state["violations"],
            proposal=None,
            message=str(exc),
            usage=current_state["usage"],
        )
        return

    final_proposal = current_state["proposal"]
    if current_state["status"] == "completed" and final_proposal is not None:
        yield PlannerStreamEvent(
            event="proposal",
            stage="completed",
            repair_attempts=current_state["repair_attempts"],
            proposal=final_proposal,
            message="排课方案已通过全部确定性校验",
            usage=current_state["usage"],
        )
    else:
        yield PlannerStreamEvent(
            event="error",
            stage="failed",
            repair_attempts=current_state["repair_attempts"],
            violations=current_state["violations"],
            proposal=None,
            message=current_state["error_message"]
            or f"经过 {current_state['repair_attempts']} 次修复仍未通过校验",
            usage=current_state["usage"],
        )


async def execute_schedule_planner(
    state: ScheduleStateDTO,
    goal: str,
    syllabus_items: list[SyllabusItemDTO] | None,
    llm_client: LLMClient,
    max_retries: int = 3,
    *,
    protected_groups: set[str] | frozenset[str] | None = None,
    target_daily_lessons: int | None = None,
) -> PlannerResult:
    """Run the planner stream to completion and return a materialized PlannerResult."""
    last_violations: list[ValidationViolation] = []
    last_usage = UsageStats()
    last_retries = 0

    async for event in run_schedule_planner(
        state=state,
        goal=goal,
        syllabus_items=syllabus_items,
        llm_client=llm_client,
        max_retries=max_retries,
        protected_groups=protected_groups,
        target_daily_lessons=target_daily_lessons,
    ):
        last_retries = event.repair_attempts
        if event.usage is not None:
            last_usage = event.usage
        if event.violations:
            last_violations = event.violations

        if event.event == "proposal" and event.proposal is not None:
            return PlannerResult(
                status="completed",
                repair_attempts=event.repair_attempts,
                violations=[],
                proposal=event.proposal,
                usage=last_usage,
            )
        if event.event == "error":
            return PlannerResult(
                status="failed",
                repair_attempts=event.repair_attempts,
                violations=event.violations or last_violations,
                proposal=None,
                usage=last_usage,
            )

    return PlannerResult(
        status="failed",
        repair_attempts=last_retries,
        violations=last_violations,
        proposal=None,
        usage=last_usage,
    )

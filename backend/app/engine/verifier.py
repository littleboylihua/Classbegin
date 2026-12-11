"""Pure-Python deterministic hard-constraint verifier for schedule states."""

from __future__ import annotations

from app.schemas.schedule import (
    ScheduleStateDTO,
    ScheduleTemplateDTO,
    TimeBlockDTO,
    ValidationViolation,
)

MINUTES_PER_DAY = 1440
DEFAULT_PROTECTED_GROUPS: frozenset[str] = frozenset(
    {"wakeup", "breakfast", "lunch", "nap", "dinner"}
)
DEFAULT_TEMPLATE_ID = "tpl_default_weekday"


class ScheduleValidationError(Exception):
    """Raised when a schedule state fails deterministic verification."""

    def __init__(self, violations: list[ValidationViolation]) -> None:
        self.violations = violations
        summary = "; ".join(f"[{v.code}] {v.message}" for v in violations)
        super().__init__(
            f"Schedule validation failed ({len(violations)} violation(s)): {summary}"
        )


def _is_strict_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def create_default_schedule_state(updated_at: int = 0) -> ScheduleStateDTO:
    """Build Phase 1's exact 9-segment, 8-lesson (50m/10m) default schedule state."""
    template = ScheduleTemplateDTO(
        id=DEFAULT_TEMPLATE_ID,
        name="默认工作日作息",
        default_class_min=50,
        default_break_min=10,
        is_default=True,
        updated_at=updated_at,
    )

    specs: list[dict[str, object]] = [
        {
            "id": "blk_wakeup",
            "section_group": "wakeup",
            "block_type": "routine",
            "slot_index": None,
            "title": "起床",
            "start_min": 420,
            "end_min": 435,
            "start_bell_sound": "prep_bell",
            "end_bell_sound": None,
        },
        {
            "id": "blk_breakfast",
            "section_group": "breakfast",
            "block_type": "routine",
            "slot_index": None,
            "title": "早餐时间",
            "start_min": 435,
            "end_min": 465,
            "start_bell_sound": None,
            "end_bell_sound": None,
        },
        {
            "id": "blk_morning_read",
            "section_group": "morning_read",
            "block_type": "routine",
            "slot_index": None,
            "title": "早读时间",
            "start_min": 465,
            "end_min": 500,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_1",
            "section_group": "morning_class",
            "block_type": "class_slot",
            "slot_index": 1,
            "title": "第1节",
            "start_min": 510,
            "end_min": 560,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_2",
            "section_group": "morning_class",
            "block_type": "class_slot",
            "slot_index": 2,
            "title": "第2节",
            "start_min": 570,
            "end_min": 620,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_3",
            "section_group": "morning_class",
            "block_type": "class_slot",
            "slot_index": 3,
            "title": "第3节",
            "start_min": 630,
            "end_min": 680,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_lunch",
            "section_group": "lunch",
            "block_type": "routine",
            "slot_index": None,
            "title": "午餐时间",
            "start_min": 690,
            "end_min": 750,
            "start_bell_sound": None,
            "end_bell_sound": None,
        },
        {
            "id": "blk_nap",
            "section_group": "nap",
            "block_type": "routine",
            "slot_index": None,
            "title": "午休",
            "start_min": 750,
            "end_min": 830,
            "start_bell_sound": None,
            "end_bell_sound": "prep_bell",
        },
        {
            "id": "blk_slot_4",
            "section_group": "afternoon_class",
            "block_type": "class_slot",
            "slot_index": 4,
            "title": "第4节",
            "start_min": 840,
            "end_min": 890,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_5",
            "section_group": "afternoon_class",
            "block_type": "class_slot",
            "slot_index": 5,
            "title": "第5节",
            "start_min": 900,
            "end_min": 950,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_6",
            "section_group": "afternoon_class",
            "block_type": "class_slot",
            "slot_index": 6,
            "title": "第6节",
            "start_min": 960,
            "end_min": 1010,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_dinner",
            "section_group": "dinner",
            "block_type": "routine",
            "slot_index": None,
            "title": "晚餐",
            "start_min": 1020,
            "end_min": 1110,
            "start_bell_sound": None,
            "end_bell_sound": None,
        },
        {
            "id": "blk_slot_7",
            "section_group": "evening_study",
            "block_type": "class_slot",
            "slot_index": 7,
            "title": "第7节",
            "start_min": 1110,
            "end_min": 1160,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
        {
            "id": "blk_slot_8",
            "section_group": "evening_study",
            "block_type": "class_slot",
            "slot_index": 8,
            "title": "第8节",
            "start_min": 1170,
            "end_min": 1220,
            "start_bell_sound": "class_start",
            "end_bell_sound": "class_end",
        },
    ]

    blocks = [
        TimeBlockDTO(
            template_id=DEFAULT_TEMPLATE_ID,
            sort_order=idx,
            **spec,  # type: ignore[arg-type]
        )
        for idx, spec in enumerate(specs, start=1)
    ]

    return ScheduleStateDTO(
        templates=[template],
        blocks_by_template_id={DEFAULT_TEMPLATE_ID: blocks},
        weekday_map={day: DEFAULT_TEMPLATE_ID for day in range(1, 8)},
        assignments=[],
    )


def verify_schedule_state(
    state: ScheduleStateDTO,
    protected_groups: set[str] | frozenset[str] | None = None,
    target_daily_lessons: int | None = None,
    lesson_tolerance: int = 0,
) -> list[ValidationViolation]:
    """Deterministically validate templates, time blocks, weekday bindings, and assignments."""
    if lesson_tolerance < 0:
        raise ValueError(f"lesson_tolerance must be >= 0, got {lesson_tolerance}.")

    violations: list[ValidationViolation] = []
    templates_by_id: dict[str, ScheduleTemplateDTO] = {
        tpl.id: tpl for tpl in state.templates
    }

    bound_days_by_tpl: dict[str, list[int]] = {}
    for day, tpl_id in state.weekday_map.items():
        if _is_strict_int(day) and 1 <= day <= 7:
            bound_days_by_tpl.setdefault(tpl_id, []).append(day)
        else:
            violations.append(
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message=f"Invalid weekday key {day!r} in weekday_map; expected integer 1..7.",
                    day_of_week=None,
                )
            )
    for days in bound_days_by_tpl.values():
        days.sort()

    # 1. Check weekday 1..7 template bindings
    for day in range(1, 8):
        if day not in state.weekday_map:
            violations.append(
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message=f"Weekday {day} is missing from weekday_map.",
                    day_of_week=day,
                )
            )
            continue

        tpl_id = state.weekday_map[day]
        in_templates = tpl_id in templates_by_id
        in_blocks = tpl_id in state.blocks_by_template_id
        if not in_templates or not in_blocks:
            missing_parts = []
            if not in_templates:
                missing_parts.append("templates")
            if not in_blocks:
                missing_parts.append("blocks_by_template_id")
            violations.append(
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message=(
                        f"Weekday {day} references template '{tpl_id}', which is missing from "
                        f"{' and '.join(missing_parts)}."
                    ),
                    day_of_week=day,
                )
            )

    # Check unreferenced template mismatches between `templates` and `blocks_by_template_id`
    all_template_ids = list(
        dict.fromkeys([*templates_by_id.keys(), *state.blocks_by_template_id.keys()])
    )
    for tpl_id in all_template_ids:
        if tpl_id in bound_days_by_tpl:
            continue
        if tpl_id not in state.blocks_by_template_id:
            violations.append(
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message=f"Template '{tpl_id}' is missing from blocks_by_template_id.",
                    day_of_week=None,
                )
            )
        elif tpl_id not in templates_by_id:
            violations.append(
                ValidationViolation(
                    code="MISSING_TEMPLATE",
                    message=f"blocks_by_template_id references unknown template '{tpl_id}'.",
                    day_of_week=None,
                )
            )

    # 2. Per-template structural checks: INVALID_RANGE, block INVALID_SLOT_INDEX, OVERLAP
    valid_slots_by_tpl: dict[str, set[int]] = {}
    for tpl_id in all_template_ids:
        if tpl_id not in state.blocks_by_template_id:
            continue

        blocks = state.blocks_by_template_id[tpl_id]
        bound_days = bound_days_by_tpl.get(tpl_id, [])
        primary_day = bound_days[0] if bound_days else None

        slot_groups: dict[int, list[str]] = {}
        numeric_blocks: list[TimeBlockDTO] = []

        for block in blocks:
            has_numeric_bounds = _is_strict_int(block.start_min) and _is_strict_int(
                block.end_min
            )
            valid_range = (
                has_numeric_bounds
                and 0 <= block.start_min < block.end_min <= MINUTES_PER_DAY
            )
            if not valid_range:
                violations.append(
                    ValidationViolation(
                        code="INVALID_RANGE",
                        message=(
                            f"Block '{block.title}' ({block.id}) in template '{tpl_id}' has "
                            f"invalid time range {block.start_min}-{block.end_min}."
                        ),
                        block_ids=[block.id],
                        day_of_week=primary_day,
                    )
                )

            if has_numeric_bounds:
                numeric_blocks.append(block)

            if block.block_type == "class_slot":
                if (
                    block.slot_index is None
                    or not _is_strict_int(block.slot_index)
                    or block.slot_index < 1
                ):
                    violations.append(
                        ValidationViolation(
                            code="INVALID_SLOT_INDEX",
                            message=(
                                f"Class slot '{block.title}' ({block.id}) in template '{tpl_id}' "
                                f"has invalid slot_index={block.slot_index!r}."
                            ),
                            block_ids=[block.id],
                            day_of_week=primary_day,
                        )
                    )
                else:
                    slot_groups.setdefault(block.slot_index, []).append(block.id)

        for slot_idx, ids in sorted(slot_groups.items()):
            if len(ids) > 1:
                violations.append(
                    ValidationViolation(
                        code="INVALID_SLOT_INDEX",
                        message=(
                            f"Duplicate slot_index {slot_idx} in template '{tpl_id}' "
                            f"across blocks: {', '.join(ids)}."
                        ),
                        block_ids=ids,
                        day_of_week=primary_day,
                    )
                )

        valid_slots_by_tpl[tpl_id] = set(slot_groups.keys())

        sorted_blocks = sorted(
            numeric_blocks,
            key=lambda b: (b.start_min, b.end_min, b.sort_order, b.id),
        )
        if len(sorted_blocks) >= 2:
            active_end_block = sorted_blocks[0]
            for curr in sorted_blocks[1:]:
                if active_end_block.end_min > curr.start_min:
                    violations.append(
                        ValidationViolation(
                            code="OVERLAP",
                            message=(
                                f"Block '{active_end_block.title}' ({active_end_block.id}, "
                                f"{active_end_block.start_min}-{active_end_block.end_min}) overlaps "
                                f"'{curr.title}' ({curr.id}, {curr.start_min}-{curr.end_min}) "
                                f"in template '{tpl_id}'."
                            ),
                            block_ids=[active_end_block.id, curr.id],
                            day_of_week=primary_day,
                        )
                    )
                if curr.end_min > active_end_block.end_min:
                    active_end_block = curr

    # 3. Daily policy checks across days 1..7: MISSING_PROTECTED_ROUTINE & LESSON_COUNT_MISMATCH
    for day in range(1, 8):
        tpl_id = state.weekday_map.get(day)
        if (
            tpl_id is None
            or tpl_id not in templates_by_id
            or tpl_id not in state.blocks_by_template_id
        ):
            continue
        blocks = state.blocks_by_template_id[tpl_id]

        if protected_groups:
            present_groups = {b.section_group for b in blocks}
            missing_groups = sorted(set(protected_groups) - present_groups)
            if missing_groups:
                violations.append(
                    ValidationViolation(
                        code="MISSING_PROTECTED_ROUTINE",
                        message=(
                            f"Day {day} (template '{tpl_id}') is missing protected routine "
                            f"section_group(s): {', '.join(missing_groups)}."
                        ),
                        block_ids=[],
                        day_of_week=day,
                    )
                )

        if target_daily_lessons is not None:
            lesson_count = sum(1 for b in blocks if b.block_type == "class_slot")
            if abs(lesson_count - target_daily_lessons) > lesson_tolerance:
                tolerance_hint = f" (±{lesson_tolerance})" if lesson_tolerance > 0 else ""
                violations.append(
                    ValidationViolation(
                        code="LESSON_COUNT_MISMATCH",
                        message=(
                            f"Day {day} (template '{tpl_id}') has {lesson_count} class_slot "
                            f"block(s), expected {target_daily_lessons}{tolerance_hint}."
                        ),
                        block_ids=[],
                        day_of_week=day,
                    )
                )

    # 4. Assignment integrity: valid slot_index in that day's bound template & no slot collision
    seen_day_slot: dict[tuple[int, int], str] = {}
    for assignment in state.assignments:
        if not _is_strict_int(assignment.day_of_week) or not (
            1 <= assignment.day_of_week <= 7
        ):
            violations.append(
                ValidationViolation(
                    code="INVALID_SLOT_INDEX",
                    message=(
                        f"Assignment '{assignment.subject}' ({assignment.id}) has invalid "
                        f"day_of_week={assignment.day_of_week!r}."
                    ),
                    block_ids=[],
                    day_of_week=None,
                )
            )
            continue

        if not _is_strict_int(assignment.slot_index) or assignment.slot_index < 1:
            violations.append(
                ValidationViolation(
                    code="INVALID_SLOT_INDEX",
                    message=(
                        f"Assignment '{assignment.subject}' ({assignment.id}) on day "
                        f"{assignment.day_of_week} has invalid slot_index={assignment.slot_index!r}."
                    ),
                    block_ids=[],
                    day_of_week=assignment.day_of_week,
                )
            )
            continue

        key = (assignment.day_of_week, assignment.slot_index)
        if key in seen_day_slot:
            violations.append(
                ValidationViolation(
                    code="OVERLAP",
                    message=(
                        f"Duplicate assignment for day {assignment.day_of_week}, "
                        f"slot_index {assignment.slot_index}: '{seen_day_slot[key]}' and "
                        f"'{assignment.id}'."
                    ),
                    block_ids=[],
                    day_of_week=assignment.day_of_week,
                )
            )
        else:
            seen_day_slot[key] = assignment.id

        tpl_id = state.weekday_map.get(assignment.day_of_week)
        if tpl_id is not None and tpl_id in valid_slots_by_tpl:
            valid_slots = valid_slots_by_tpl[tpl_id]
            if assignment.slot_index not in valid_slots:
                violations.append(
                    ValidationViolation(
                        code="INVALID_SLOT_INDEX",
                        message=(
                            f"Assignment '{assignment.subject}' ({assignment.id}) on day "
                            f"{assignment.day_of_week} references slot_index={assignment.slot_index}, "
                            f"which does not exist in template '{tpl_id}' "
                            f"(valid slots: {sorted(valid_slots)})."
                        ),
                        block_ids=[],
                        day_of_week=assignment.day_of_week,
                    )
                )

    return violations

"""In-memory dry-run schedule sandbox mirroring mobile template-cloning & slot semantics."""

from __future__ import annotations

import uuid
from typing import Any

from app.engine.verifier import (
    MINUTES_PER_DAY,
    ScheduleValidationError,
    _is_strict_int,
    verify_schedule_state,
)
from app.schemas.schedule import (
    BellSoundId,
    EditScope,
    ScheduleDiffOp,
    SchedulePlanProposal,
    ScheduleStateDTO,
    ScheduleTemplateDTO,
    SectionGroup,
    TimeBlockDTO,
    WeeklyAssignmentDTO,
)

WEEKDAY_LABELS: dict[int, str] = {
    1: "周一",
    2: "周二",
    3: "周三",
    4: "周四",
    5: "周五",
    6: "周六",
    7: "周日",
}

CASCADE_GROUPS: tuple[SectionGroup, ...] = (
    "morning_class",
    "afternoon_class",
    "evening_study",
)


def _validate_day_of_week(day_of_week: int) -> None:
    if not _is_strict_int(day_of_week) or not (1 <= day_of_week <= 7):
        raise ValueError(f"Invalid day_of_week {day_of_week!r}; expected integer 1..7.")


def _format_min(minute: int) -> str:
    return f"{minute // 60:02d}:{minute % 60:02d}"


def _strip_template_prefix(block_id: str, source_template_id: str) -> str:
    prefix = f"{source_template_id}:"
    return block_id[len(prefix) :] if source_template_id and block_id.startswith(prefix) else block_id


def _default_bell_pair(block: TimeBlockDTO) -> tuple[BellSoundId | None, BellSoundId | None]:
    if block.block_type == "class_slot" or block.section_group == "morning_read":
        return ("class_start", "class_end")
    if block.section_group == "wakeup":
        return ("prep_bell", None)
    if block.section_group == "nap":
        return (None, "prep_bell")
    return ("gentle_chime", None)


class ScheduleSandbox:
    """Isolated dry-run state editor that emits verified SchedulePlanProposal objects."""

    def __init__(self, initial_state: ScheduleStateDTO) -> None:
        self._state: ScheduleStateDTO = initial_state.model_copy(deep=True)
        self._diff_ops: list[ScheduleDiffOp] = []
        self._referenced_syllabus_item_ids: set[str] = set()
        self._id_seq: int = 0

    def _next_id(self, prefix: str, existing_ids: set[str]) -> str:
        while True:
            self._id_seq += 1
            candidate = f"{prefix}_{self._id_seq}"
            if candidate not in existing_ids:
                return candidate

    def _get_template_and_blocks(
        self, day_of_week: int
    ) -> tuple[ScheduleTemplateDTO, list[TimeBlockDTO], list[int]]:
        _validate_day_of_week(day_of_week)
        tpl_id = self._state.weekday_map.get(day_of_week)
        if tpl_id is None:
            raise ValueError(f"No schedule template bound to day_of_week={day_of_week}.")
        tpl = next((t for t in self._state.templates if t.id == tpl_id), None)
        if tpl is None or tpl_id not in self._state.blocks_by_template_id:
            raise ValueError(
                f"Bound template '{tpl_id}' for day_of_week={day_of_week} does not exist."
            )
        blocks = self._state.blocks_by_template_id[tpl_id]
        bound_days = sorted(
            d for d, tid in self._state.weekday_map.items() if tid == tpl_id
        )
        return tpl, blocks, bound_days

    def _resolve_block_index(
        self, blocks: list[TimeBlockDTO], block_id: str, template_id: str
    ) -> int:
        for idx, block in enumerate(blocks):
            if block.id == block_id:
                return idx

        target_base = block_id.rsplit(":", 1)[-1]
        matches = [
            idx
            for idx, block in enumerate(blocks)
            if block.id.rsplit(":", 1)[-1] == target_base
        ]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            matched_ids = [blocks[i].id for i in matches]
            raise ValueError(
                f"Ambiguous block_id '{block_id}' in template '{template_id}': {matched_ids}"
            )
        raise ValueError(f"Block '{block_id}' not found in template '{template_id}'.")

    def _ensure_editable_template(
        self, day_of_week: int, scope: EditScope
    ) -> tuple[ScheduleTemplateDTO, list[TimeBlockDTO], bool, list[int]]:
        if scope not in ("template", "day_only"):
            raise ValueError(f"Invalid scope {scope!r}; expected 'template' or 'day_only'.")

        current_tpl, current_blocks, bound_days = self._get_template_and_blocks(day_of_week)
        should_clone = scope == "day_only" and len(bound_days) > 1
        if not should_clone:
            return current_tpl, current_blocks, False, bound_days

        existing_tpl_ids = {t.id for t in self._state.templates}
        new_tpl_id = self._next_id(f"tpl_day{day_of_week}", existing_tpl_ids)
        cloned_tpl = ScheduleTemplateDTO(
            id=new_tpl_id,
            name=f"{WEEKDAY_LABELS[day_of_week]}自定义",
            default_class_min=current_tpl.default_class_min,
            default_break_min=current_tpl.default_break_min,
            is_default=False,
            updated_at=current_tpl.updated_at,
        )
        cloned_blocks = [
            block.model_copy(
                update={
                    "id": (
                        f"{new_tpl_id}:"
                        f"{_strip_template_prefix(block.id, block.template_id or current_tpl.id)}"
                    ),
                    "template_id": new_tpl_id,
                }
            )
            for block in current_blocks
        ]

        self._state.templates.append(cloned_tpl)
        self._state.blocks_by_template_id[new_tpl_id] = cloned_blocks
        self._state.weekday_map[day_of_week] = new_tpl_id

        self._diff_ops.append(
            ScheduleDiffOp(
                op="clone_template",
                description=(
                    f"为{WEEKDAY_LABELS[day_of_week]}创建独立作息模板「{cloned_tpl.name}」"
                ),
                day_of_week=day_of_week,
                slot_index=None,
                before={
                    "template_id": current_tpl.id,
                    "template_name": current_tpl.name,
                },
                after={
                    "template_id": cloned_tpl.id,
                    "template_name": cloned_tpl.name,
                },
            )
        )
        return cloned_tpl, cloned_blocks, True, [day_of_week]

    def _valid_slot_set(self, day_of_week: int) -> set[int]:
        _, blocks, _ = self._get_template_and_blocks(day_of_week)
        return {
            b.slot_index
            for b in blocks
            if b.block_type == "class_slot" and b.slot_index is not None
        }

    def _find_assignment_index(self, day_of_week: int, slot_index: int) -> int | None:
        for idx, assignment in enumerate(self._state.assignments):
            if assignment.day_of_week == day_of_week and assignment.slot_index == slot_index:
                return idx
        return None

    def inspect_schedule(self, day_of_week: int | None = None) -> dict[str, Any]:
        """Return a JSON-serializable summary of templates, blocks, and assignments."""
        if day_of_week is not None:
            _validate_day_of_week(day_of_week)
            days = [day_of_week]
        else:
            days = sorted(self._state.weekday_map.keys())

        templates_by_id = {t.id: t for t in self._state.templates}
        day_summaries: list[dict[str, Any]] = []

        for day in days:
            tpl_id = self._state.weekday_map.get(day)
            tpl = templates_by_id.get(tpl_id) if tpl_id is not None else None
            blocks = (
                self._state.blocks_by_template_id.get(tpl_id, [])
                if tpl_id is not None
                else []
            )
            sorted_blocks = sorted(
                blocks, key=lambda b: (b.start_min, b.end_min, b.sort_order, b.id)
            )
            day_assignments = sorted(
                (a for a in self._state.assignments if a.day_of_week == day),
                key=lambda a: a.slot_index,
            )
            shared_days = (
                sorted(d for d, tid in self._state.weekday_map.items() if tid == tpl_id)
                if tpl_id is not None
                else []
            )
            day_summaries.append(
                {
                    "day_of_week": day,
                    "day_label": WEEKDAY_LABELS.get(day, str(day)),
                    "template_id": tpl_id,
                    "template_name": tpl.name if tpl else None,
                    "default_class_min": tpl.default_class_min if tpl else None,
                    "default_break_min": tpl.default_break_min if tpl else None,
                    "shared_with_days": shared_days,
                    "blocks": [
                        {
                            "id": b.id,
                            "section_group": b.section_group,
                            "block_type": b.block_type,
                            "slot_index": b.slot_index,
                            "title": b.title,
                            "start_min": b.start_min,
                            "end_min": b.end_min,
                            "duration_min": b.end_min - b.start_min,
                            "start_time": _format_min(b.start_min),
                            "end_time": _format_min(b.end_min),
                            "start_bell_sound": b.start_bell_sound,
                            "end_bell_sound": b.end_bell_sound,
                            "bell_enabled": bool(b.start_bell_sound or b.end_bell_sound),
                        }
                        for b in sorted_blocks
                    ],
                    "assignments": [a.model_dump() for a in day_assignments],
                }
            )

        return {
            "days": day_summaries,
            "template_count": len(self._state.templates),
            "total_assignments": len(self._state.assignments),
        }

    def update_time_block(
        self,
        day_of_week: int,
        block_id: str,
        start_min: int,
        end_min: int,
        scope: EditScope = "template",
        bell_enabled: bool | None = None,
    ) -> dict[str, Any]:
        """Update a time block's bounds and optional bell toggle under template or day_only scope."""
        _validate_day_of_week(day_of_week)
        if not _is_strict_int(start_min) or not _is_strict_int(end_min):
            raise ValueError("start_min and end_min must be integers.")
        if not (0 <= start_min < end_min <= MINUTES_PER_DAY):
            raise ValueError(
                f"Invalid block range {start_min}-{end_min}; must satisfy 0 <= start_min < end_min <= 1440."
            )

        # Pre-check block resolution before cloning so invalid calls do not mutate state
        pre_tpl, pre_blocks, _ = self._get_template_and_blocks(day_of_week)
        self._resolve_block_index(pre_blocks, block_id, pre_tpl.id)

        target_tpl, target_blocks, cloned, affected_days = self._ensure_editable_template(
            day_of_week, scope
        )
        block_idx = self._resolve_block_index(target_blocks, block_id, target_tpl.id)
        before_block = target_blocks[block_idx]

        start_bell = before_block.start_bell_sound
        end_bell = before_block.end_bell_sound
        if bell_enabled is False:
            start_bell = None
            end_bell = None
        elif bell_enabled is True and start_bell is None and end_bell is None:
            start_bell, end_bell = _default_bell_pair(before_block)

        updated_block = before_block.model_copy(
            update={
                "start_min": start_min,
                "end_min": end_min,
                "start_bell_sound": start_bell,
                "end_bell_sound": end_bell,
            }
        )
        target_blocks[block_idx] = updated_block

        self._diff_ops.append(
            ScheduleDiffOp(
                op="update_block",
                description=(
                    f"调整{WEEKDAY_LABELS[day_of_week]}「{updated_block.title}」为 "
                    f"{_format_min(start_min)}-{_format_min(end_min)}"
                ),
                day_of_week=day_of_week,
                slot_index=updated_block.slot_index,
                before={
                    "block_id": before_block.id,
                    "template_id": before_block.template_id,
                    "start_min": before_block.start_min,
                    "end_min": before_block.end_min,
                    "start_bell_sound": before_block.start_bell_sound,
                    "end_bell_sound": before_block.end_bell_sound,
                },
                after={
                    "block_id": updated_block.id,
                    "template_id": updated_block.template_id,
                    "start_min": updated_block.start_min,
                    "end_min": updated_block.end_min,
                    "start_bell_sound": updated_block.start_bell_sound,
                    "end_bell_sound": updated_block.end_bell_sound,
                },
            )
        )

        violations = verify_schedule_state(self._state)
        return {
            "status": "updated",
            "template_id": target_tpl.id,
            "cloned": cloned,
            "affected_days": affected_days,
            "block": updated_block.model_dump(),
            "violations": [v.model_dump() for v in violations],
        }

    def batch_update_class_duration(
        self,
        day_of_week: int,
        duration_min: int,
        break_min: int,
        scope: EditScope = "template",
    ) -> dict[str, Any]:
        """Cascade class_slot start/end bounds per section group under template or day_only scope."""
        _validate_day_of_week(day_of_week)
        if not _is_strict_int(duration_min) or not _is_strict_int(break_min):
            raise ValueError("duration_min and break_min must be integers.")
        if duration_min <= 0 or break_min < 0:
            raise ValueError(
                f"duration_min ({duration_min}) must be > 0 and break_min ({break_min}) must be >= 0."
            )

        # Pre-validate cascaded bounds before mutating/cloning
        _, pre_blocks, _ = self._get_template_and_blocks(day_of_week)
        stride = duration_min + break_min
        for group in CASCADE_GROUPS:
            group_slots = sorted(
                (
                    b
                    for b in pre_blocks
                    if b.section_group == group and b.block_type == "class_slot"
                ),
                key=lambda b: (b.sort_order, b.start_min, b.id),
            )
            if not group_slots:
                continue
            anchor_start = group_slots[0].start_min
            last_end = anchor_start + (len(group_slots) - 1) * stride + duration_min
            if last_end > MINUTES_PER_DAY:
                raise ValueError(
                    f"Cascading {group} with {duration_min}m class / {break_min}m break "
                    f"exceeds midnight ({last_end} > {MINUTES_PER_DAY})."
                )

        target_tpl, target_blocks, cloned, affected_days = self._ensure_editable_template(
            day_of_week, scope
        )
        old_class_min = target_tpl.default_class_min
        old_break_min = target_tpl.default_break_min

        before_slots: list[dict[str, Any]] = []
        after_slots: list[dict[str, Any]] = []
        updated_block_models: list[dict[str, Any]] = []

        index_by_id = {b.id: idx for idx, b in enumerate(target_blocks)}
        for group in CASCADE_GROUPS:
            group_slots = sorted(
                (
                    b
                    for b in target_blocks
                    if b.section_group == group and b.block_type == "class_slot"
                ),
                key=lambda b: (b.sort_order, b.start_min, b.id),
            )
            if not group_slots:
                continue

            anchor_start = group_slots[0].start_min
            for i, slot_block in enumerate(group_slots):
                new_start = anchor_start + i * stride
                new_end = new_start + duration_min
                before_slots.append(
                    {
                        "block_id": slot_block.id,
                        "slot_index": slot_block.slot_index,
                        "start_min": slot_block.start_min,
                        "end_min": slot_block.end_min,
                    }
                )
                updated = slot_block.model_copy(
                    update={"start_min": new_start, "end_min": new_end}
                )
                target_blocks[index_by_id[slot_block.id]] = updated
                after_slots.append(
                    {
                        "block_id": updated.id,
                        "slot_index": updated.slot_index,
                        "start_min": updated.start_min,
                        "end_min": updated.end_min,
                    }
                )
                updated_block_models.append(updated.model_dump())

        target_tpl.default_class_min = duration_min
        target_tpl.default_break_min = break_min

        self._diff_ops.append(
            ScheduleDiffOp(
                op="batch_duration",
                description=(
                    f"批量调整{WEEKDAY_LABELS[day_of_week]}单节时长为 {duration_min} 分钟、"
                    f"课间 {break_min} 分钟"
                ),
                day_of_week=day_of_week,
                slot_index=None,
                before={
                    "template_id": target_tpl.id,
                    "default_class_min": old_class_min,
                    "default_break_min": old_break_min,
                    "slots": before_slots,
                },
                after={
                    "template_id": target_tpl.id,
                    "default_class_min": duration_min,
                    "default_break_min": break_min,
                    "slots": after_slots,
                },
            )
        )

        violations = verify_schedule_state(self._state)
        return {
            "status": "updated",
            "template_id": target_tpl.id,
            "cloned": cloned,
            "affected_days": affected_days,
            "default_class_min": duration_min,
            "default_break_min": break_min,
            "updated_blocks": updated_block_models,
            "violations": [v.model_dump() for v in violations],
        }

    def assign_course(
        self,
        day_of_week: int,
        slot_index: int,
        subject: str,
        task_detail: str | None = None,
        source_ref: str | None = None,
        syllabus_item_id: str | None = None,
        color_hex: str = "#2563EB",
    ) -> dict[str, Any]:
        """Assign or update a course on a validated (day_of_week, slot_index)."""
        _validate_day_of_week(day_of_week)
        clean_subject = subject.strip()
        if not clean_subject:
            raise ValueError("subject must be non-empty.")

        valid_slots = self._valid_slot_set(day_of_week)
        if not _is_strict_int(slot_index) or slot_index not in valid_slots:
            raise ValueError(
                f"slot_index {slot_index!r} does not exist on day_of_week={day_of_week} "
                f"(valid slots: {sorted(valid_slots)})."
            )

        existing_idx = self._find_assignment_index(day_of_week, slot_index)
        if existing_idx is not None:
            before_asg = self._state.assignments[existing_idx]
            before_dump = before_asg.model_dump()
            updated_asg = before_asg.model_copy(
                update={
                    "subject": clean_subject,
                    "task_detail": task_detail,
                    "source_ref": source_ref,
                    "syllabus_item_id": syllabus_item_id,
                    "color_hex": color_hex,
                }
            )
            self._state.assignments[existing_idx] = updated_asg
        else:
            before_dump = None
            existing_ids = {a.id for a in self._state.assignments}
            new_id = self._next_id(f"asg_d{day_of_week}_s{slot_index}", existing_ids)
            updated_asg = WeeklyAssignmentDTO(
                id=new_id,
                day_of_week=day_of_week,
                slot_index=slot_index,
                subject=clean_subject,
                task_detail=task_detail,
                syllabus_item_id=syllabus_item_id,
                source_ref=source_ref,
                color_hex=color_hex,
            )
            self._state.assignments.append(updated_asg)

        if syllabus_item_id:
            self._referenced_syllabus_item_ids.add(syllabus_item_id)

        self._diff_ops.append(
            ScheduleDiffOp(
                op="assign_course",
                description=(
                    f"安排{WEEKDAY_LABELS[day_of_week]}第{slot_index}节为「{clean_subject}」"
                ),
                day_of_week=day_of_week,
                slot_index=slot_index,
                before=before_dump,
                after=updated_asg.model_dump(),
            )
        )
        return {"status": "assigned", "assignment": updated_asg.model_dump()}

    def swap_courses(
        self, day_a: int, slot_a: int, day_b: int, slot_b: int
    ) -> dict[str, Any]:
        """Swap course assignments between two valid slots (handling empty slots cleanly)."""
        _validate_day_of_week(day_a)
        _validate_day_of_week(day_b)

        valid_a = self._valid_slot_set(day_a)
        if not _is_strict_int(slot_a) or slot_a not in valid_a:
            raise ValueError(
                f"slot_a={slot_a!r} does not exist on day_a={day_a} (valid: {sorted(valid_a)})."
            )
        valid_b = self._valid_slot_set(day_b)
        if not _is_strict_int(slot_b) or slot_b not in valid_b:
            raise ValueError(
                f"slot_b={slot_b!r} does not exist on day_b={day_b} (valid: {sorted(valid_b)})."
            )

        idx_a = self._find_assignment_index(day_a, slot_a)
        idx_b = self._find_assignment_index(day_b, slot_b)
        asg_a = self._state.assignments[idx_a] if idx_a is not None else None
        asg_b = self._state.assignments[idx_b] if idx_b is not None else None

        before = {
            "slot_a": asg_a.model_dump() if asg_a else None,
            "slot_b": asg_b.model_dump() if asg_b else None,
        }

        if (day_a, slot_a) != (day_b, slot_b):
            if asg_a is not None and asg_b is not None:
                self._state.assignments[idx_a] = asg_a.model_copy(
                    update={
                        "subject": asg_b.subject,
                        "task_detail": asg_b.task_detail,
                        "syllabus_item_id": asg_b.syllabus_item_id,
                        "source_ref": asg_b.source_ref,
                        "color_hex": asg_b.color_hex,
                    }
                )
                self._state.assignments[idx_b] = asg_b.model_copy(
                    update={
                        "subject": asg_a.subject,
                        "task_detail": asg_a.task_detail,
                        "syllabus_item_id": asg_a.syllabus_item_id,
                        "source_ref": asg_a.source_ref,
                        "color_hex": asg_a.color_hex,
                    }
                )
            elif asg_a is not None:
                self._state.assignments[idx_a] = asg_a.model_copy(
                    update={"day_of_week": day_b, "slot_index": slot_b}
                )
            elif asg_b is not None:
                self._state.assignments[idx_b] = asg_b.model_copy(
                    update={"day_of_week": day_a, "slot_index": slot_a}
                )

        new_idx_a = self._find_assignment_index(day_a, slot_a)
        new_idx_b = self._find_assignment_index(day_b, slot_b)
        new_asg_a = self._state.assignments[new_idx_a] if new_idx_a is not None else None
        new_asg_b = self._state.assignments[new_idx_b] if new_idx_b is not None else None

        after = {
            "slot_a": new_asg_a.model_dump() if new_asg_a else None,
            "slot_b": new_asg_b.model_dump() if new_asg_b else None,
        }

        self._diff_ops.append(
            ScheduleDiffOp(
                op="swap_courses",
                description=(
                    f"对调{WEEKDAY_LABELS[day_a]}第{slot_a}节与"
                    f"{WEEKDAY_LABELS[day_b]}第{slot_b}节课程"
                ),
                day_of_week=day_a,
                slot_index=slot_a,
                before=before,
                after=after,
            )
        )
        return {"status": "swapped", "slot_a": after["slot_a"], "slot_b": after["slot_b"]}

    def clear_slot(self, day_of_week: int, slot_index: int) -> dict[str, Any]:
        """Remove an assignment at (day_of_week, slot_index) if present."""
        _validate_day_of_week(day_of_week)
        if not _is_strict_int(slot_index):
            raise ValueError(f"slot_index must be an integer, got {slot_index!r}.")
        existing_idx = self._find_assignment_index(day_of_week, slot_index)
        valid_slots = self._valid_slot_set(day_of_week)
        if existing_idx is None and slot_index not in valid_slots:
            raise ValueError(
                f"slot_index {slot_index!r} does not exist on day_of_week={day_of_week} "
                f"(valid slots: {sorted(valid_slots)})."
            )

        removed_dump: dict[str, Any] | None = None
        if existing_idx is not None:
            removed = self._state.assignments.pop(existing_idx)
            removed_dump = removed.model_dump()

        self._diff_ops.append(
            ScheduleDiffOp(
                op="clear_slot",
                description=f"清空{WEEKDAY_LABELS[day_of_week]}第{slot_index}节安排",
                day_of_week=day_of_week,
                slot_index=slot_index,
                before=removed_dump,
                after=None,
            )
        )
        return {"status": "cleared", "cleared": removed_dump}

    @property
    def diff_ops(self) -> list[ScheduleDiffOp]:
        """Return a deep copy of recorded dry-run schedule diff operations."""
        return [op.model_copy(deep=True) for op in self._diff_ops]

    def get_state(self) -> ScheduleStateDTO:
        """Return a deep copy of the current sandbox state."""
        return self._state.model_copy(deep=True)

    def build_proposal(
        self,
        summary: str,
        reasoning: str,
        repair_attempts: int = 0,
        protected_groups: set[str] | frozenset[str] | None = None,
        target_daily_lessons: int | None = None,
        lesson_tolerance: int = 0,
    ) -> SchedulePlanProposal:
        """Run deterministic verification and emit a validated SchedulePlanProposal."""
        violations = verify_schedule_state(
            self._state,
            protected_groups=protected_groups,
            target_daily_lessons=target_daily_lessons,
            lesson_tolerance=lesson_tolerance,
        )
        if violations:
            raise ScheduleValidationError(violations)

        return SchedulePlanProposal(
            proposal_id=f"prop_{uuid.uuid4().hex[:12]}",
            summary=summary,
            reasoning=reasoning,
            diff_ops=[op.model_copy(deep=True) for op in self._diff_ops],
            proposed_state=self.get_state(),
            referenced_syllabus_item_ids=sorted(self._referenced_syllabus_item_ids),
            repair_attempts=repair_attempts,
        )

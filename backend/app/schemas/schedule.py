"""Pydantic v2 contracts matching Phase 1 SQLite columns and AI engine proposals."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

SectionGroup = Literal[
    "wakeup",
    "breakfast",
    "morning_read",
    "morning_class",
    "lunch",
    "nap",
    "afternoon_class",
    "dinner",
    "evening_study",
    "custom",
]
BlockType = Literal["routine", "class_slot"]
BellSoundId = Literal["class_start", "class_end", "prep_bell", "gentle_chime"]
EditScope = Literal["template", "day_only"]
AttendanceStatus = Literal["completed", "partial", "missed", "skipped"]
SyllabusItemStatus = Literal["pending", "scheduled", "completed"]


class ScheduleTemplateDTO(BaseModel):
    """Daily timetable template mirroring `schedule_templates`."""

    id: str
    name: str
    default_class_min: int = Field(default=50, gt=0)
    default_break_min: int = Field(default=10, ge=0)
    is_default: bool = False
    updated_at: int = 0


class TimeBlockDTO(BaseModel):
    """Single routine or class slot within a template, mirroring `time_blocks`."""

    id: str
    template_id: str
    section_group: SectionGroup
    block_type: BlockType
    slot_index: int | None = None
    title: str
    start_min: int = Field(ge=0, lt=1440)
    end_min: int = Field(gt=0, le=1440)
    sort_order: int = 0
    start_bell_sound: BellSoundId | None = None
    end_bell_sound: BellSoundId | None = None

    @model_validator(mode="after")
    def _validate_time_range(self) -> TimeBlockDTO:
        if self.start_min >= self.end_min:
            raise ValueError(
                f"start_min ({self.start_min}) must be less than end_min ({self.end_min})"
            )
        return self


class WeeklyAssignmentDTO(BaseModel):
    """Course assignment for a weekday + slot, mirroring `weekly_assignments`."""

    id: str
    day_of_week: int = Field(ge=1, le=7)
    slot_index: int = Field(ge=1)
    subject: str
    task_detail: str | None = None
    syllabus_item_id: str | None = None
    source_ref: str | None = None
    color_hex: str = "#2563EB"


class AttendanceLogDTO(BaseModel):
    """Check-in record mirroring `attendance_logs`."""

    id: str
    date_str: str
    day_of_week: int = Field(ge=1, le=7)
    slot_index: int = Field(ge=1)
    subject: str
    checked_in_at: int | None = None
    late_minutes: int = 0
    completion_status: AttendanceStatus
    note: str | None = None
    created_at: int = 0


class SyllabusItemDTO(BaseModel):
    """Extracted study unit from an uploaded document, mirroring `syllabus_items`."""

    id: str
    document_id: str
    title: str
    subject: str
    estimated_lessons: int = Field(default=1, ge=1)
    source_ref: str
    status: SyllabusItemStatus = "pending"
    sort_order: int = 0


class ScheduleStateDTO(BaseModel):
    """Complete snapshot of mobile schedule templates, blocks, weekday mapping, and courses."""

    templates: list[ScheduleTemplateDTO]
    blocks_by_template_id: dict[str, list[TimeBlockDTO]]
    weekday_map: dict[int, str]
    assignments: list[WeeklyAssignmentDTO]


ValidationViolationCode = Literal[
    "INVALID_RANGE",
    "OVERLAP",
    "INVALID_SLOT_INDEX",
    "MISSING_PROTECTED_ROUTINE",
    "LESSON_COUNT_MISMATCH",
    "MISSING_TEMPLATE",
]


class ValidationViolation(BaseModel):
    """Deterministic schedule verifier finding."""

    code: ValidationViolationCode
    message: str
    block_ids: list[str] = Field(default_factory=list)
    day_of_week: int | None = None


class ScheduleDiffOp(BaseModel):
    """Single atomic dry-run mutation shown to the user before applying."""

    op: Literal[
        "update_block",
        "clone_template",
        "assign_course",
        "swap_courses",
        "clear_slot",
        "batch_duration",
    ]
    description: str
    day_of_week: int | None = None
    slot_index: int | None = None
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None


class SchedulePlanProposal(BaseModel):
    """Verified AI proposal ready for mobile diff preview and transactional apply."""

    proposal_id: str
    summary: str
    reasoning: str
    diff_ops: list[ScheduleDiffOp]
    proposed_state: ScheduleStateDTO
    referenced_syllabus_item_ids: list[str] = Field(default_factory=list)
    repair_attempts: int = 0


class UsageStats(BaseModel):
    """Token and latency telemetry captured per LLM call."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    latency_ms: float = 0.0
    model: str = ""

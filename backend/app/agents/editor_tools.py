"""OpenAI function-calling tool schemas and sandbox executor for natural-language schedule edits."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from app.engine.sandbox import ScheduleSandbox
from app.engine.verifier import _is_strict_int
from app.storage.db import BackendStore

EDITOR_TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "inspect_schedule",
            "description": (
                "Inspect the current dry-run schedule blocks, weekday bindings, and course assignments."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "day_of_week": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 7,
                        "description": "Optional weekday 1 (Monday) through 7 (Sunday). Omit to inspect all days.",
                    }
                },
                "required": [],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "update_time_block",
            "description": (
                "Update a routine or class_slot time block's start/end minutes (from 00:00) and optional bell toggle. "
                "Use scope='day_only' when modifying only a specific weekday; use scope='template' to update all days sharing the template."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "day_of_week": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 7,
                        "description": "Weekday 1 (Mon) through 7 (Sun).",
                    },
                    "block_id": {
                        "type": "string",
                        "description": "Exact ID of the time block to modify (e.g. 'blk_morning_read').",
                    },
                    "start_min": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 1439,
                        "description": "New start time in minutes since 00:00 (e.g. 465 for 07:45).",
                    },
                    "end_min": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1440,
                        "description": "New end time in minutes since 00:00 (e.g. 490 for 08:10).",
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["template", "day_only"],
                        "description": "'day_only' clones only the specified weekday; 'template' edits the shared template.",
                    },
                    "bell_enabled": {
                        "type": "boolean",
                        "description": "Optional bell toggle for this block.",
                    },
                },
                "required": ["day_of_week", "block_id", "start_min", "end_min", "scope"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "batch_update_class_duration",
            "description": (
                "Cascade class duration and break minutes across morning, afternoon, and evening class slots."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "day_of_week": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 7,
                        "description": "Weekday 1 (Mon) through 7 (Sun).",
                    },
                    "duration_min": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Single class duration in minutes (> 0).",
                    },
                    "break_min": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Break duration between adjacent classes in minutes (>= 0).",
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["template", "day_only"],
                        "description": "'day_only' clones only this weekday; 'template' updates the shared template.",
                    },
                },
                "required": ["day_of_week", "duration_min", "break_min", "scope"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "assign_course",
            "description": "Assign or update a course on a specific weekday and 1-based class slot_index.",
            "parameters": {
                "type": "object",
                "properties": {
                    "day_of_week": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 7,
                        "description": "Weekday 1 (Mon) through 7 (Sun).",
                    },
                    "slot_index": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "1-based class slot index (e.g. 1..8).",
                    },
                    "subject": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Course or study subject name.",
                    },
                    "task_detail": {
                        "type": "string",
                        "description": "Optional study focus or chapter detail.",
                    },
                    "source_ref": {
                        "type": "string",
                        "description": "Optional syllabus source reference (chapter/pages).",
                    },
                    "syllabus_item_id": {
                        "type": "string",
                        "description": "Optional syllabus backlog item ID.",
                    },
                    "color_hex": {
                        "type": "string",
                        "description": "Optional card hex color (defaults to '#2563EB').",
                    },
                },
                "required": ["day_of_week", "slot_index", "subject"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "swap_courses",
            "description": "Swap course assignments between two valid (day, slot_index) positions.",
            "parameters": {
                "type": "object",
                "properties": {
                    "day_a": {"type": "integer", "minimum": 1, "maximum": 7},
                    "slot_a": {"type": "integer", "minimum": 1},
                    "day_b": {"type": "integer", "minimum": 1, "maximum": 7},
                    "slot_b": {"type": "integer", "minimum": 1},
                },
                "required": ["day_a", "slot_a", "day_b", "slot_b"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "clear_slot",
            "description": "Clear any scheduled course at (day_of_week, slot_index).",
            "parameters": {
                "type": "object",
                "properties": {
                    "day_of_week": {"type": "integer", "minimum": 1, "maximum": 7},
                    "slot_index": {"type": "integer", "minimum": 1},
                },
                "required": ["day_of_week", "slot_index"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "pull_syllabus_tasks",
            "description": "Fetch pending syllabus backlog study tasks from the local syllabus store.",
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "Maximum number of pending items to return (default 10).",
                    },
                    "subject": {
                        "type": "string",
                        "description": "Optional subject filter.",
                    },
                },
                "required": [],
                "additionalProperties": False,
            },
        },
    },
]


def _optional_str(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be a string.")
    return value


def _require_str(args: dict[str, Any], field_name: str) -> str:
    value = args[field_name]
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be a string.")
    return value


def _handle_inspect_schedule(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    return sandbox.inspect_schedule(day_of_week=args.get("day_of_week"))


def _handle_update_time_block(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    bell_enabled = args.get("bell_enabled")
    if bell_enabled is not None and not isinstance(bell_enabled, bool):
        raise ValueError("bell_enabled must be a boolean or null.")
    return sandbox.update_time_block(
        day_of_week=args["day_of_week"],
        block_id=_require_str(args, "block_id"),
        start_min=args["start_min"],
        end_min=args["end_min"],
        scope=args["scope"],
        bell_enabled=bell_enabled,
    )


def _handle_batch_update_class_duration(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    return sandbox.batch_update_class_duration(
        day_of_week=args["day_of_week"],
        duration_min=args["duration_min"],
        break_min=args["break_min"],
        scope=args["scope"],
    )


def _handle_assign_course(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    return sandbox.assign_course(
        day_of_week=args["day_of_week"],
        slot_index=args["slot_index"],
        subject=_require_str(args, "subject"),
        task_detail=_optional_str(args.get("task_detail"), "task_detail"),
        source_ref=_optional_str(args.get("source_ref"), "source_ref"),
        syllabus_item_id=_optional_str(args.get("syllabus_item_id"), "syllabus_item_id"),
        color_hex=_optional_str(args.get("color_hex"), "color_hex") or "#2563EB",
    )


def _handle_swap_courses(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    return sandbox.swap_courses(
        day_a=args["day_a"],
        slot_a=args["slot_a"],
        day_b=args["day_b"],
        slot_b=args["slot_b"],
    )


def _handle_clear_slot(
    args: dict[str, Any], sandbox: ScheduleSandbox, _store: BackendStore | None
) -> dict[str, Any]:
    return sandbox.clear_slot(
        day_of_week=args["day_of_week"],
        slot_index=args["slot_index"],
    )


def _is_ordered_subsequence(needle: str, haystack: str) -> bool:
    """Return True if all non-whitespace chars of `needle` appear in order in `haystack`."""
    compact = "".join(needle.split())
    if not compact:
        return False
    it = iter(haystack)
    return all(ch in it for ch in compact)


def _handle_pull_syllabus_tasks(
    args: dict[str, Any], _sandbox: ScheduleSandbox, store: BackendStore | None
) -> dict[str, Any]:
    raw_limit = args.get("limit", 10)
    limit = 10 if raw_limit is None else raw_limit
    if not _is_strict_int(limit) or limit < 1:
        raise ValueError(f"limit must be a positive integer, got {raw_limit!r}.")
    limit = min(limit, 50)

    subject = _optional_str(args.get("subject"), "subject")
    if store is None:
        return {"tasks": [], "count": 0}

    pending = store.list_syllabus_items(status="pending")
    if subject and subject.strip():
        needle = subject.strip().lower()
        exact = [item for item in pending if item.subject.strip().lower() == needle]
        substring = (
            exact
            if exact
            else [
                item
                for item in pending
                if needle in item.subject.lower()
                or item.subject.lower() in needle
                or needle in item.title.lower()
            ]
        )
        matched = (
            substring
            if substring
            else [
                item
                for item in pending
                if _is_ordered_subsequence(needle, item.subject.lower())
                or _is_ordered_subsequence(needle, item.title.lower())
            ]
        )
    else:
        matched = pending

    sliced = matched[:limit]
    return {"tasks": [item.model_dump() for item in sliced], "count": len(sliced)}


_ToolHandler = Callable[
    [dict[str, Any], ScheduleSandbox, BackendStore | None], dict[str, Any]
]

_TOOL_REGISTRY: dict[str, tuple[frozenset[str], _ToolHandler]] = {
    "inspect_schedule": (
        frozenset({"day_of_week"}),
        _handle_inspect_schedule,
    ),
    "update_time_block": (
        frozenset({"day_of_week", "block_id", "start_min", "end_min", "scope", "bell_enabled"}),
        _handle_update_time_block,
    ),
    "batch_update_class_duration": (
        frozenset({"day_of_week", "duration_min", "break_min", "scope"}),
        _handle_batch_update_class_duration,
    ),
    "assign_course": (
        frozenset(
            {
                "day_of_week",
                "slot_index",
                "subject",
                "task_detail",
                "source_ref",
                "syllabus_item_id",
                "color_hex",
            }
        ),
        _handle_assign_course,
    ),
    "swap_courses": (
        frozenset({"day_a", "slot_a", "day_b", "slot_b"}),
        _handle_swap_courses,
    ),
    "clear_slot": (
        frozenset({"day_of_week", "slot_index"}),
        _handle_clear_slot,
    ),
    "pull_syllabus_tasks": (
        frozenset({"limit", "subject"}),
        _handle_pull_syllabus_tasks,
    ),
}


def execute_editor_tool(
    name: str,
    args: dict[str, Any],
    sandbox: ScheduleSandbox,
    store: BackendStore | None = None,
) -> dict[str, Any]:
    """Execute one editor tool against `sandbox` (and read-only `store`) without crashing."""
    entry = _TOOL_REGISTRY.get(name)
    if entry is None:
        return {"ok": False, "error": f"Unknown editor tool: {name!r}"}

    if not isinstance(args, dict):
        return {"ok": False, "error": f"Tool arguments for {name!r} must be a dict."}

    allowed_keys, handler = entry
    try:
        unexpected = sorted(set(args.keys()) - allowed_keys)
        if unexpected:
            raise TypeError(f"Unexpected argument(s) for {name}: {unexpected}")
        payload = handler(args, sandbox, store)
    except KeyError as exc:
        return {"ok": False, "error": f"Missing required argument: {exc}"}
    except (ValueError, TypeError) as exc:
        return {"ok": False, "error": str(exc)}

    return {"ok": True, **payload}

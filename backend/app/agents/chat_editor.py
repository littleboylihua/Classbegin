"""Sandboxed Tool Calling natural-language timetable editor with multi-turn SQLite history."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.agents.editor_tools import EDITOR_TOOL_SCHEMAS, execute_editor_tool
from app.engine.sandbox import ScheduleSandbox
from app.engine.verifier import verify_schedule_state
from app.llm.client import LLMClient, ToolCallDTO, ToolTurnResponse, merge_usage
from app.schemas.schedule import (
    ScheduleDiffOp,
    SchedulePlanProposal,
    ScheduleStateDTO,
    UsageStats,
    ValidationViolation,
)
from app.storage.db import BackendStore


class ChatEditStreamEvent(BaseModel):
    """SSE event emitted during sandboxed Tool Calling schedule editing."""

    event: Literal["tool_call", "tool_result", "message", "proposal", "error"]
    tool_call_id: str | None = None
    tool_name: str | None = None
    tool_args: dict[str, Any] | None = None
    tool_result: dict[str, Any] | None = None
    content: str | None = None
    proposal: SchedulePlanProposal | None = None
    violations: list[ValidationViolation] = Field(default_factory=list)
    usage: UsageStats | None = None


class ChatEditResult(BaseModel):
    """Materialized result of running a full chat-edit turn."""

    session_id: str
    reply: str
    tool_calls: list[ToolCallDTO] = Field(default_factory=list)
    proposal: SchedulePlanProposal | None = None
    violations: list[ValidationViolation] = Field(default_factory=list)
    usage: UsageStats = Field(default_factory=UsageStats)


def _build_compact_snapshot(state: ScheduleStateDTO) -> dict[str, Any]:
    """Serialize templates, weekday bindings, and assignments concisely for system context."""
    return {
        "weekday_map": {
            str(day): tpl_id for day, tpl_id in sorted(state.weekday_map.items())
        },
        "templates": [
            {
                "id": tpl.id,
                "name": tpl.name,
                "default_class_min": tpl.default_class_min,
                "default_break_min": tpl.default_break_min,
                "days": sorted(d for d, tid in state.weekday_map.items() if tid == tpl.id),
                "blocks": [
                    {
                        "id": blk.id,
                        "section_group": blk.section_group,
                        "block_type": blk.block_type,
                        "slot_index": blk.slot_index,
                        "title": blk.title,
                        "start_min": blk.start_min,
                        "end_min": blk.end_min,
                        "duration_min": blk.end_min - blk.start_min,
                    }
                    for blk in sorted(
                        state.blocks_by_template_id.get(tpl.id, []),
                        key=lambda b: (b.start_min, b.end_min, b.sort_order, b.id),
                    )
                ],
            }
            for tpl in state.templates
        ],
        "assignments": [asg.model_dump(exclude_none=True) for asg in state.assignments],
    }


def _build_system_prompt(
    state: ScheduleStateDTO,
    protected_groups: set[str] | frozenset[str] | None,
) -> str:
    snapshot_json = json.dumps(_build_compact_snapshot(state), ensure_ascii=False)
    protected_text = (
        ", ".join(sorted(protected_groups)) if protected_groups else "none specified"
    )
    return (
        "You are ClassBegin's sandboxed natural-language timetable editor.\n"
        "Use the provided tools to inspect or edit the user's dry-run schedule safely.\n\n"
        "CRITICAL RULES:\n"
        "1. Scope selection: ALWAYS pass scope='day_only' when the user names a specific weekday "
        "(e.g. '周三', '星期五', 'Wednesday') so only that day's template is cloned without altering other weekdays. "
        "Pass scope='template' ONLY when the user asks to change all weekdays or the shared default template.\n"
        "2. Weekdays & slots: day_of_week uses 1=周一 through 7=周日. Always check block_id and slot_index from the "
        "snapshot below (e.g., morning slots are 1-3, afternoon slots are 4-6 so 下午第三节 is slot_index=6).\n"
        "3. Constraints: Keep 0 <= start_min < end_min <= 1440 with zero overlaps, and preserve protected routines "
        f"({protected_text}). If a tool returns ok=false or violations, fix the error in your next tool call.\n"
        "4. Backlog & clarification: Use pull_syllabus_tasks when scheduling pending syllabus tasks. "
        "If a request is ambiguous or purely a question, respond clearly without calling mutation tools.\n\n"
        f"Current schedule snapshot:\n{snapshot_json}"
    )


def _assistant_tool_call_message(turn: ToolTurnResponse) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": turn.content,
        "tool_calls": [
            {
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": tc.name,
                    "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                },
            }
            for tc in turn.tool_calls
        ],
    }


def _build_proposal_summary(reply_text: str, diff_ops: list[ScheduleDiffOp]) -> str:
    non_clone_descriptions = [
        op.description for op in diff_ops if op.op != "clone_template"
    ]
    if non_clone_descriptions:
        return "；".join(non_clone_descriptions)
    if diff_ops:
        return "；".join(op.description for op in diff_ops)
    return reply_text


async def run_chat_edit(
    session_id: str,
    user_message: str,
    state: ScheduleStateDTO,
    llm_client: LLMClient,
    store: BackendStore,
    *,
    max_tool_steps: int = 6,
    protected_groups: set[str] | frozenset[str] | None = None,
) -> AsyncIterator[ChatEditStreamEvent]:
    """Run a multi-turn sandboxed Tool Calling edit loop and yield SSE events."""
    clean_session = session_id.strip()
    clean_message = user_message.strip()
    if not clean_session:
        raise ValueError("session_id must be non-empty.")
    if not clean_message:
        raise ValueError("user_message must be non-empty.")
    if max_tool_steps < 1:
        raise ValueError(f"max_tool_steps must be >= 1, got {max_tool_steps}.")

    history = store.get_chat_history(clean_session)
    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": _build_system_prompt(state, protected_groups),
        },
        *history,
        {"role": "user", "content": clean_message},
    ]

    sandbox = ScheduleSandbox(state)
    total_usage = UsageStats()
    final_reply = ""
    last_content = ""
    completed_naturally = False

    try:
        for _ in range(max_tool_steps):
            turn, step_usage = await llm_client.complete_with_tools(
                messages, EDITOR_TOOL_SCHEMAS
            )
            total_usage = merge_usage(total_usage, step_usage)
            if turn.content:
                last_content = turn.content.strip()

            if not turn.tool_calls:
                final_reply = last_content
                completed_naturally = True
                break

            messages.append(_assistant_tool_call_message(turn))
            for tc in turn.tool_calls:
                yield ChatEditStreamEvent(
                    event="tool_call",
                    tool_call_id=tc.id,
                    tool_name=tc.name,
                    tool_args=tc.arguments,
                    usage=total_usage,
                )
                result = execute_editor_tool(
                    tc.name, tc.arguments, sandbox, store=store
                )
                yield ChatEditStreamEvent(
                    event="tool_result",
                    tool_call_id=tc.id,
                    tool_name=tc.name,
                    tool_result=result,
                    usage=total_usage,
                )
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "name": tc.name,
                        "content": json.dumps(result, ensure_ascii=False),
                    }
                )
    except AssertionError:
        raise
    except Exception as exc:
        yield ChatEditStreamEvent(
            event="error",
            content=str(exc),
            proposal=None,
            usage=total_usage,
        )
        return

    if not completed_naturally:
        error_text = (
            f"工具调用已达到最大步数上限（{max_tool_steps} 步），未完成本次修改，"
            "请缩小调整范围后重试。"
        )
        store.save_chat_message(clean_session, "user", clean_message)
        store.save_chat_message(clean_session, "assistant", error_text)
        yield ChatEditStreamEvent(
            event="error",
            content=error_text,
            proposal=None,
            violations=[],
            usage=total_usage,
        )
        return

    diff_ops = list(sandbox._diff_ops)
    if diff_ops:
        violations = verify_schedule_state(
            sandbox.get_state(),
            protected_groups=protected_groups,
        )
        if violations:
            details = "; ".join(f"[{v.code}] {v.message}" for v in violations)
            error_text = f"修改未能通过安全校验，已拦截未生效变更：{details}"
            store.save_chat_message(clean_session, "user", clean_message)
            store.save_chat_message(clean_session, "assistant", error_text)
            yield ChatEditStreamEvent(
                event="error",
                content=error_text,
                proposal=None,
                violations=violations,
                usage=total_usage,
            )
            return

        summary = _build_proposal_summary(final_reply or last_content, diff_ops)
        reply_text = final_reply or last_content or summary
        proposal = sandbox.build_proposal(
            summary=summary,
            reasoning=reply_text,
            protected_groups=protected_groups,
        )
        store.save_chat_message(clean_session, "user", clean_message)
        store.save_chat_message(clean_session, "assistant", reply_text)
        yield ChatEditStreamEvent(
            event="message",
            content=reply_text,
            proposal=None,
            usage=total_usage,
        )
        yield ChatEditStreamEvent(
            event="proposal",
            content=reply_text,
            proposal=proposal,
            usage=total_usage,
        )
        return

    reply_text = final_reply or last_content or "请提供需要调整的星期、课时或具体时间。"
    store.save_chat_message(clean_session, "user", clean_message)
    store.save_chat_message(clean_session, "assistant", reply_text)
    yield ChatEditStreamEvent(
        event="message",
        content=reply_text,
        proposal=None,
        usage=total_usage,
    )


async def execute_chat_edit(
    session_id: str,
    user_message: str,
    state: ScheduleStateDTO,
    llm_client: LLMClient,
    store: BackendStore,
    *,
    max_tool_steps: int = 6,
    protected_groups: set[str] | frozenset[str] | None = None,
) -> ChatEditResult:
    """Run `run_chat_edit` to completion and materialize a `ChatEditResult`."""
    collected_calls: list[ToolCallDTO] = []
    reply = ""
    proposal: SchedulePlanProposal | None = None
    violations: list[ValidationViolation] = []
    usage = UsageStats()

    async for event in run_chat_edit(
        session_id=session_id,
        user_message=user_message,
        state=state,
        llm_client=llm_client,
        store=store,
        max_tool_steps=max_tool_steps,
        protected_groups=protected_groups,
    ):
        if event.usage is not None:
            usage = event.usage
        if event.event == "tool_call" and event.tool_name is not None:
            collected_calls.append(
                ToolCallDTO(
                    id=event.tool_call_id or f"call_{len(collected_calls) + 1}",
                    name=event.tool_name,
                    arguments=event.tool_args or {},
                )
            )
        elif event.event == "message" and event.content is not None:
            reply = event.content
        elif event.event == "proposal" and event.proposal is not None:
            proposal = event.proposal
            if event.content is not None:
                reply = event.content
        elif event.event == "error":
            proposal = None
            violations = event.violations
            if event.content is not None:
                reply = event.content

    return ChatEditResult(
        session_id=session_id.strip(),
        reply=reply,
        tool_calls=collected_calls,
        proposal=proposal,
        violations=violations,
        usage=usage,
    )

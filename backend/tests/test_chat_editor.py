from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, TypeVar

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.agents.chat_editor import (
    ChatEditResult,
    ChatEditStreamEvent,
    execute_chat_edit,
    run_chat_edit,
)
from app.agents.editor_tools import EDITOR_TOOL_SCHEMAS, execute_editor_tool
from app.config import get_settings
from app.dependencies import get_backend_store as dep_get_backend_store
from app.engine.sandbox import ScheduleSandbox
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    create_default_schedule_state,
    verify_schedule_state,
)
from app.llm.client import ToolCallDTO, ToolTurnResponse
from app.main import app, get_backend_store, get_llm_client
from app.schemas.schedule import SchedulePlanProposal, SyllabusItemDTO, UsageStats
from app.storage.db import BackendStore

T = TypeVar("T", bound=BaseModel)


class ScriptedToolMockLLMClient:
    """Deterministic scripted LLMClient returning ToolTurnResponse sequences."""

    def __init__(self, turns: list[tuple[ToolTurnResponse, UsageStats]]) -> None:
        self._turns = list(turns)
        self.calls: list[dict[str, Any]] = []

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        raise NotImplementedError("Chat editor tests only use complete_with_tools.")

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[ToolTurnResponse, UsageStats]:
        if len(self.calls) >= len(self._turns):
            raise AssertionError(
                f"Mock LLM called {len(self.calls) + 1} times, only {len(self._turns)} scripted."
            )
        self.calls.append(
            {
                "messages": [dict(m) for m in messages],
                "tools": list(tools),
                "temperature": temperature,
            }
        )
        turn, usage = self._turns[len(self.calls) - 1]
        return turn, usage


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


def test_backend_store_chat_history_foreign_keys_and_syllabus_helpers(tmp_path: Path):
    db_file = tmp_path / "nested" / "store" / "classbegin.db"
    store = BackendStore(db_file)
    store.init_db()
    assert db_file.exists()

    # Save 3 messages in the same millisecond to verify chronological ordering + limit slicing
    store.save_chat_message("sess-1", "user", "第一句", now_ms=1000)
    store.save_chat_message("sess-1", "assistant", "第二句", now_ms=1000)
    store.save_chat_message("sess-1", "user", "第三句", now_ms=1000)

    full_history = store.get_chat_history("sess-1", limit=20)
    assert full_history == [
        {"role": "user", "content": "第一句"},
        {"role": "assistant", "content": "第二句"},
        {"role": "user", "content": "第三句"},
    ]
    recent_two = store.get_chat_history("sess-1", limit=2)
    assert recent_two == [
        {"role": "assistant", "content": "第二句"},
        {"role": "user", "content": "第三句"},
    ]

    # Foreign keys enforced: orphan insert fails and parent deletion cascades
    with sqlite3.connect(db_file) as conn:
        conn.execute("PRAGMA foreign_keys = ON;")
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO syllabus_items (id, document_id, title, subject, estimated_lessons, source_ref)
                VALUES ('orphan', 'missing-doc', 'Ghost', 'Math', 1, 'p.1')
                """
            )
        conn.execute("DELETE FROM chat_sessions WHERE id = 'sess-1'")
    assert store.get_chat_history("sess-1") == []

    doc = store.create_syllabus_document(
        doc_id="doc-math",
        filename="math_outline.md",
        subject="高等数学",
        page_count=5,
        chunk_count=3,
        items=[
            SyllabusItemDTO(
                id="syl-1",
                document_id="doc-math",
                title="第1章 函数与极限",
                subject="高等数学",
                estimated_lessons=2,
                source_ref="第1章 p.1-15",
                status="pending",
                sort_order=1,
            ),
            SyllabusItemDTO(
                id="syl-2",
                document_id="doc-math",
                title="第2章 导数与微分",
                subject="高等数学",
                estimated_lessons=2,
                source_ref="第2章 p.16-30",
                status="pending",
                sort_order=2,
            ),
        ],
    )
    assert doc["id"] == "doc-math"
    assert len(store.list_syllabus_documents()) == 1
    assert [item.id for item in store.list_syllabus_items(document_id="doc-math")] == [
        "syl-1",
        "syl-2",
    ]

    updated = store.update_syllabus_item_status("syl-1", "completed")
    assert updated is not None
    assert updated.status == "completed"
    assert [item.id for item in store.list_syllabus_items(status="pending")] == ["syl-2"]
    assert store.update_syllabus_item_status("nonexistent", "scheduled") is None

    # :memory: database preserves state across calls without creating a file
    mem_store = BackendStore(":memory:")
    mem_store.init_db()
    mem_store.save_chat_message("mem-sess", "user", "hello")
    assert mem_store.get_chat_history("mem-sess") == [{"role": "user", "content": "hello"}]
    mem_store.close()


def test_editor_tools_schema_and_execution_against_sandbox_and_store():
    tool_names = [tool["function"]["name"] for tool in EDITOR_TOOL_SCHEMAS]
    assert tool_names == [
        "inspect_schedule",
        "update_time_block",
        "batch_update_class_duration",
        "assign_course",
        "swap_courses",
        "clear_slot",
        "pull_syllabus_tasks",
    ]

    store = BackendStore(":memory:")
    store.init_db()
    store.create_syllabus_document(
        doc_id="doc-algo",
        filename="algo.md",
        subject="算法刷题",
        page_count=4,
        chunk_count=2,
        items=[
            SyllabusItemDTO(
                id="syl-algo-1",
                document_id="doc-algo",
                title="二分查找与双指针",
                subject="算法刷题",
                estimated_lessons=1,
                source_ref="专题1 p.1-8",
                status="pending",
                sort_order=1,
            ),
            SyllabusItemDTO(
                id="syl-eng-1",
                document_id="doc-algo",
                title="阅读精练 Unit 1",
                subject="英语",
                estimated_lessons=1,
                source_ref="Unit 1",
                status="pending",
                sort_order=2,
            ),
            SyllabusItemDTO(
                id="syl-math-1",
                document_id="doc-algo",
                title="极限与连续",
                subject="高等数学",
                estimated_lessons=1,
                source_ref="第1章 p.1",
                status="pending",
                sort_order=3,
            ),
            SyllabusItemDTO(
                id="syl-la-1",
                document_id="doc-algo",
                title="矩阵与行列式",
                subject="线性代数",
                estimated_lessons=1,
                source_ref="第1章 p.1",
                status="pending",
                sort_order=4,
            ),
            SyllabusItemDTO(
                id="syl-phy-1",
                document_id="doc-algo",
                title="刚体力学",
                subject="大学物理",
                estimated_lessons=1,
                source_ref="第2章 p.10",
                status="pending",
                sort_order=5,
            ),
        ],
    )

    initial = create_default_schedule_state()
    frozen = initial.model_copy(deep=True)
    sandbox = ScheduleSandbox(initial)

    pulled = execute_editor_tool(
        "pull_syllabus_tasks",
        {"limit": 5, "subject": "算法"},
        sandbox,
        store=store,
    )
    assert pulled["ok"] is True
    assert pulled["count"] == 1
    assert pulled["tasks"][0]["id"] == "syl-algo-1"

    # Abbreviation / ordered subsequence matches (高数 -> 高等数学, 线代 -> 线性代数, 大物 -> 大学物理)
    for abbr, expected_id in [("高数", "syl-math-1"), ("线代", "syl-la-1"), ("大物", "syl-phy-1")]:
        abbr_res = execute_editor_tool(
            "pull_syllabus_tasks",
            {"limit": 5, "subject": abbr},
            sandbox,
            store=store,
        )
        assert abbr_res["ok"] is True
        assert abbr_res["count"] == 1
        assert abbr_res["tasks"][0]["id"] == expected_id

    none_res = execute_editor_tool(
        "pull_syllabus_tasks",
        {"limit": 5, "subject": "化学"},
        sandbox,
        store=store,
    )
    assert none_res == {"ok": True, "tasks": [], "count": 0}

    inspected = execute_editor_tool("inspect_schedule", {"day_of_week": 3}, sandbox)
    assert inspected["ok"] is True
    assert inspected["days"][0]["day_of_week"] == 3

    assigned = execute_editor_tool(
        "assign_course",
        {
            "day_of_week": 3,
            "slot_index": 6,
            "subject": "算法刷题",
            "syllabus_item_id": "syl-algo-1",
            "source_ref": "专题1 p.1-8",
        },
        sandbox,
    )
    assert assigned["ok"] is True

    swapped = execute_editor_tool(
        "swap_courses",
        {"day_a": 3, "slot_a": 6, "day_b": 4, "slot_b": 1},
        sandbox,
    )
    assert swapped["ok"] is True

    cleared = execute_editor_tool("clear_slot", {"day_of_week": 4, "slot_index": 1}, sandbox)
    assert cleared["ok"] is True

    batched = execute_editor_tool(
        "batch_update_class_duration",
        {"day_of_week": 5, "duration_min": 45, "break_min": 10, "scope": "day_only"},
        sandbox,
    )
    assert batched["ok"] is True
    assert batched["cloned"] is True

    # Invalid arguments return {"ok": False, "error": ...} instead of raising
    bad_slot = execute_editor_tool(
        "assign_course",
        {"day_of_week": 3, "slot_index": 99, "subject": "不存在"},
        sandbox,
    )
    assert bad_slot["ok"] is False
    assert "99" in bad_slot["error"]

    unknown_tool = execute_editor_tool("nonexistent_tool", {}, sandbox)
    assert unknown_tool["ok"] is False
    assert "Unknown" in unknown_tool["error"]

    missing_arg = execute_editor_tool("clear_slot", {"day_of_week": 1}, sandbox)
    assert missing_arg["ok"] is False
    assert missing_arg["error"].startswith("Missing required argument:")

    assert initial == frozen


@pytest.mark.asyncio
async def test_chat_editor_review_focus_2_day_only_clone_and_multi_turn_memory():
    """Review Focus #2: Wednesday-only edits + sandbox isolation + multi-turn store memory."""
    initial_state = create_default_schedule_state()
    frozen = initial_state.model_copy(deep=True)
    store = BackendStore(":memory:")
    store.init_db()

    # Turn 1: User asks to swap Wed afternoon 3rd slot (slot 6) and shrink Wed morning read to 25m
    turn1_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_assign_wed",
                            name="assign_course",
                            arguments={
                                "day_of_week": 3,
                                "slot_index": 6,
                                "subject": "算法刷题",
                                "task_detail": "专项刷题训练",
                            },
                        ),
                        ToolCallDTO(
                            id="call_shrink_mr",
                            name="update_time_block",
                            arguments={
                                "day_of_week": 3,
                                "block_id": "blk_morning_read",
                                "start_min": 465,
                                "end_min": 490,
                                "scope": "day_only",
                            },
                        ),
                    ],
                ),
                UsageStats(prompt_tokens=200, completion_tokens=60, total_tokens=260, latency_ms=55.0, model="mock-tool"),
            ),
            (
                ToolTurnResponse(
                    content="已为周三克隆独立作息模板，将早读缩短至 07:45-08:10（25分钟），并将周三下午第3节（第6节）安排为「算法刷题」，周一/二/四/五保持不变。",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=310, completion_tokens=50, total_tokens=360, latency_ms=45.0, model="mock-tool"),
            ),
        ]
    )

    events: list[ChatEditStreamEvent] = []
    async for ev in run_chat_edit(
        session_id="session-rf2",
        user_message="把周三下午第三节换成刷算法，早读缩到 25 分钟",
        state=initial_state,
        llm_client=turn1_llm,
        store=store,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
    ):
        events.append(ev)

    assert [ev.event for ev in events] == [
        "tool_call",
        "tool_result",
        "tool_call",
        "tool_result",
        "message",
        "proposal",
    ]
    assert events[0].tool_name == "assign_course"
    assert events[1].tool_result is not None and events[1].tool_result["ok"] is True
    assert events[2].tool_name == "update_time_block"
    assert events[3].tool_result is not None and events[3].tool_result["cloned"] is True

    proposal = events[-1].proposal
    assert isinstance(proposal, SchedulePlanProposal)
    proposed = proposal.proposed_state

    # Initial state is strictly unmutated
    assert initial_state == frozen

    # Wednesday is cloned onto its own template; Mon/Tue/Thu/Fri stay on default template intact
    wed_tpl_id = proposed.weekday_map[3]
    assert wed_tpl_id != "tpl_default_weekday"
    for day in (1, 2, 4, 5, 6, 7):
        assert proposed.weekday_map[day] == "tpl_default_weekday"

    wed_mr = next(
        b
        for b in proposed.blocks_by_template_id[wed_tpl_id]
        if b.section_group == "morning_read"
    )
    assert (wed_mr.start_min, wed_mr.end_min) == (465, 490)

    default_mr = next(
        b
        for b in proposed.blocks_by_template_id["tpl_default_weekday"]
        if b.section_group == "morning_read"
    )
    assert (default_mr.start_min, default_mr.end_min) == (465, 500)

    assert len(proposed.assignments) == 1
    assert proposed.assignments[0].day_of_week == 3
    assert proposed.assignments[0].slot_index == 6
    assert proposed.assignments[0].subject == "算法刷题"
    assert (
        verify_schedule_state(
            proposed,
            protected_groups=DEFAULT_PROTECTED_GROUPS,
            target_daily_lessons=8,
        )
        == []
    )
    assert events[-1].usage is not None
    assert events[-1].usage.total_tokens == 620

    # Turn 1 must be persisted in BackendStore
    saved_history = store.get_chat_history("session-rf2")
    assert len(saved_history) == 2
    assert saved_history[0] == {
        "role": "user",
        "content": "把周三下午第三节换成刷算法，早读缩到 25 分钟",
    }
    assert saved_history[1]["role"] == "assistant"
    assert "算法刷题" in saved_history[1]["content"]

    # Turn 2: Follow-up message in same session_id receives prior history from BackendStore
    turn2_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_assign_thu",
                            name="assign_course",
                            arguments={
                                "day_of_week": 4,
                                "slot_index": 6,
                                "subject": "英语阅读",
                            },
                        )
                    ],
                ),
                UsageStats(prompt_tokens=280, completion_tokens=30, total_tokens=310, latency_ms=40.0, model="mock-tool"),
            ),
            (
                ToolTurnResponse(
                    content="好的，已将周四第6节安排为「英语阅读」。",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=330, completion_tokens=25, total_tokens=355, latency_ms=35.0, model="mock-tool"),
            ),
        ]
    )

    turn2_result = await execute_chat_edit(
        session_id="session-rf2",
        user_message="顺便把周四同一节安排成英语阅读",
        state=proposed,
        llm_client=turn2_llm,
        store=store,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
    )
    assert isinstance(turn2_result, ChatEditResult)
    assert turn2_result.proposal is not None
    assert len(turn2_result.tool_calls) == 1
    assert turn2_result.tool_calls[0].id == "call_assign_thu"

    turn2_messages = turn2_llm.calls[0]["messages"]
    assert turn2_messages[0]["role"] == "system"
    assert "scope" in turn2_messages[0]["content"]
    assert turn2_messages[1] == saved_history[0]
    assert turn2_messages[2] == saved_history[1]
    assert turn2_messages[3] == {
        "role": "user",
        "content": "顺便把周四同一节安排成英语阅读",
    }
    assert len(store.get_chat_history("session-rf2")) == 4


@pytest.mark.asyncio
async def test_chat_editor_self_corrects_tool_error_and_rejects_invalid_final_state():
    initial_state = create_default_schedule_state()
    store = BackendStore(":memory:")
    store.init_db()

    # Case A: Tool error returned to LLM -> LLM self-corrects on next turn
    self_correct_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_bad",
                            name="assign_course",
                            arguments={"day_of_week": 3, "slot_index": 99, "subject": "算法刷题"},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=100, completion_tokens=20, total_tokens=120, latency_ms=20.0, model="mock"),
            ),
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_good",
                            name="assign_course",
                            arguments={"day_of_week": 3, "slot_index": 6, "subject": "算法刷题"},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=150, completion_tokens=20, total_tokens=170, latency_ms=20.0, model="mock"),
            ),
            (
                ToolTurnResponse(
                    content="已修正为周三第6节算法刷题。",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=180, completion_tokens=20, total_tokens=200, latency_ms=20.0, model="mock"),
            ),
        ]
    )

    corrected = await execute_chat_edit(
        session_id="sess-correct",
        user_message="周三下午安排算法刷题",
        state=initial_state,
        llm_client=self_correct_llm,
        store=store,
    )
    assert corrected.proposal is not None
    assert corrected.violations == []
    assert corrected.proposal.proposed_state.assignments[0].slot_index == 6

    # Ensure tool error payload reached LLM on turn 2
    turn2_tool_msg = next(
        m for m in self_correct_llm.calls[1]["messages"] if m["role"] == "tool"
    )
    assert json.loads(turn2_tool_msg["content"])["ok"] is False

    # Case B: LLM mutates block into an overlap and finishes -> MUST reject with error and proposal=None
    invalid_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_overlap",
                            name="update_time_block",
                            arguments={
                                "day_of_week": 3,
                                "block_id": "blk_morning_read",
                                "start_min": 465,
                                "end_min": 530,
                                "scope": "day_only",
                            },
                        )
                    ],
                ),
                UsageStats(prompt_tokens=100, completion_tokens=20, total_tokens=120, latency_ms=20.0, model="mock"),
            ),
            (
                ToolTurnResponse(
                    content="已延长早读至530。",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=120, completion_tokens=15, total_tokens=135, latency_ms=20.0, model="mock"),
            ),
        ]
    )

    rejected = await execute_chat_edit(
        session_id="sess-invalid",
        user_message="把周三早读延长到8点50",
        state=initial_state,
        llm_client=invalid_llm,
        store=store,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
    )
    assert rejected.proposal is None
    assert any(v.code == "OVERLAP" for v in rejected.violations)


@pytest.mark.asyncio
async def test_chat_editor_clarification_without_mutations_and_max_tool_steps_bound():
    initial_state = create_default_schedule_state()
    store = BackendStore(":memory:")
    store.init_db()

    # Read-only / clarification turn emits message with proposal=None
    clarify_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content="请问您想调整星期几的哪一节课？",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=90, completion_tokens=15, total_tokens=105, latency_ms=15.0, model="mock"),
            )
        ]
    )
    clarify_events = [
        ev
        async for ev in run_chat_edit(
            session_id="sess-clarify",
            user_message="帮我调一下课",
            state=initial_state,
            llm_client=clarify_llm,
            store=store,
        )
    ]
    assert [ev.event for ev in clarify_events] == ["message"]
    assert clarify_events[0].proposal is None
    assert clarify_events[0].content == "请问您想调整星期几的哪一节课？"

    # Runaway tool-call loop halts cleanly at max_tool_steps with error event and proposal=None
    looping_turns = [
        (
            ToolTurnResponse(
                content=None,
                tool_calls=[
                    ToolCallDTO(
                        id=f"call_loop_{i}",
                        name="inspect_schedule",
                        arguments={"day_of_week": 1},
                    )
                ],
            ),
            UsageStats(prompt_tokens=50, completion_tokens=10, total_tokens=60, latency_ms=10.0, model="mock"),
        )
        for i in range(10)
    ]
    loop_llm = ScriptedToolMockLLMClient(looping_turns)
    loop_result = await execute_chat_edit(
        session_id="sess-loop",
        user_message="查看课表",
        state=initial_state,
        llm_client=loop_llm,
        store=store,
        max_tool_steps=3,
    )
    assert len(loop_llm.calls) == 3
    assert len(loop_result.tool_calls) == 3
    assert loop_result.proposal is None
    assert "3" in loop_result.reply

    # Exhausting max_tool_steps AFTER an earlier mutation MUST emit error with proposal=None (no half-applied proposal)
    mutating_exhaust_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_mut_1",
                            name="assign_course",
                            arguments={"day_of_week": 1, "slot_index": 1, "subject": "高等数学"},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=80, completion_tokens=15, total_tokens=95, latency_ms=10.0, model="mock"),
            ),
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_mut_2",
                            name="inspect_schedule",
                            arguments={"day_of_week": 1},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=90, completion_tokens=15, total_tokens=105, latency_ms=10.0, model="mock"),
            ),
        ]
    )
    exhaust_events = [
        ev
        async for ev in run_chat_edit(
            session_id="sess-exhaust-mut",
            user_message="安排周一第一节高数并继续调整",
            state=initial_state,
            llm_client=mutating_exhaust_llm,
            store=store,
            max_tool_steps=2,
        )
    ]
    assert exhaust_events[-1].event == "error"
    assert exhaust_events[-1].proposal is None
    assert "2" in (exhaust_events[-1].content or "")
    assert "proposal" not in [ev.event for ev in exhaust_events]
    exhaust_history = store.get_chat_history("sess-exhaust-mut")
    assert len(exhaust_history) == 2
    assert exhaust_history[1]["role"] == "assistant"
    assert "2" in exhaust_history[1]["content"]


def test_post_schedule_chat_edit_sse_endpoint_streams_and_persists_session(tmp_path: Path):
    initial_state = create_default_schedule_state()
    store = BackendStore(tmp_path / "chat_sse.db")
    store.init_db()

    mock_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_sse_1",
                            name="assign_course",
                            arguments={
                                "day_of_week": 3,
                                "slot_index": 6,
                                "subject": "算法刷题",
                            },
                        ),
                        ToolCallDTO(
                            id="call_sse_2",
                            name="update_time_block",
                            arguments={
                                "day_of_week": 3,
                                "block_id": "blk_morning_read",
                                "start_min": 465,
                                "end_min": 490,
                                "scope": "day_only",
                            },
                        ),
                    ],
                ),
                UsageStats(prompt_tokens=200, completion_tokens=40, total_tokens=240, latency_ms=30.0, model="mock-sse"),
            ),
            (
                ToolTurnResponse(
                    content="周三课程与早读已调整完成。",
                    tool_calls=[],
                ),
                UsageStats(prompt_tokens=260, completion_tokens=30, total_tokens=290, latency_ms=25.0, model="mock-sse"),
            ),
        ]
    )

    app.dependency_overrides[get_llm_client] = lambda: mock_llm
    app.dependency_overrides[get_backend_store] = lambda: store
    try:
        client = TestClient(app)
        bad_resp = client.post(
            "/api/v1/schedule/chat-edit",
            json={
                "session_id": "",
                "message": "调整周三课表",
                "state": initial_state.model_dump(),
            },
        )
        assert bad_resp.status_code == 422

        payload = {
            "session_id": "http-sess-1",
            "message": "把周三下午第三节换成刷算法，早读缩到 25 分钟",
            "state": initial_state.model_dump(),
            "protected_groups": sorted(DEFAULT_PROTECTED_GROUPS),
        }
        with client.stream("POST", "/api/v1/schedule/chat-edit", json=payload) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            raw_body = response.read().decode("utf-8")
    finally:
        app.dependency_overrides.clear()

    frames = _parse_sse_frames(raw_body)
    assert [name for name, _ in frames] == [
        "tool_call",
        "tool_result",
        "tool_call",
        "tool_result",
        "message",
        "proposal",
    ]
    final_event = ChatEditStreamEvent.model_validate(frames[-1][1])
    assert isinstance(final_event.proposal, SchedulePlanProposal)
    assert final_event.proposal.proposed_state.weekday_map[3] != "tpl_default_weekday"
    assert final_event.proposal.proposed_state.weekday_map[1] == "tpl_default_weekday"
    assert final_event.proposal.proposed_state.assignments[0].subject == "算法刷题"
    assert verify_schedule_state(final_event.proposal.proposed_state) == []

    history = store.get_chat_history("http-sess-1")
    assert len(history) == 2
    assert history[0]["role"] == "user"
    assert history[1]["role"] == "assistant"

    # Follow-up HTTP request on same session_id receives history; invalid mutation emits SSE error
    assert get_backend_store is dep_get_backend_store
    invalid_http_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_bad_sse",
                            name="update_time_block",
                            arguments={
                                "day_of_week": 3,
                                "block_id": "blk_morning_read",
                                "start_min": 465,
                                "end_min": 525,
                                "scope": "day_only",
                            },
                        )
                    ],
                ),
                UsageStats(prompt_tokens=150, completion_tokens=20, total_tokens=170, latency_ms=20.0, model="mock-sse"),
            ),
            (
                ToolTurnResponse(content="尝试延长早读。", tool_calls=[]),
                UsageStats(prompt_tokens=170, completion_tokens=10, total_tokens=180, latency_ms=15.0, model="mock-sse"),
            ),
        ]
    )
    app.dependency_overrides[get_llm_client] = lambda: invalid_http_llm
    app.dependency_overrides[get_backend_store] = lambda: store
    try:
        client = TestClient(app)
        with client.stream(
            "POST",
            "/api/v1/schedule/chat-edit",
            json={
                "session_id": "http-sess-1",
                "message": "再把周三早读延到8点45",
                "state": initial_state.model_dump(),
                "protected_groups": sorted(DEFAULT_PROTECTED_GROUPS),
            },
        ) as resp2:
            assert resp2.status_code == 200
            err_body = resp2.read().decode("utf-8")
    finally:
        app.dependency_overrides.clear()

    err_frames = _parse_sse_frames(err_body)
    assert err_frames[-1][0] == "error"
    err_event = ChatEditStreamEvent.model_validate(err_frames[-1][1])
    assert err_event.proposal is None
    assert any(v.code == "OVERLAP" for v in err_event.violations)
    # Turn 1 history was passed into Turn 2's LLM messages
    assert invalid_http_llm.calls[0]["messages"][1] == history[0]
    assert invalid_http_llm.calls[0]["messages"][2] == history[1]


@pytest.mark.asyncio
async def test_chat_editor_pulls_syllabus_tasks_and_links_referenced_item_ids(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "app_data"))
    get_settings.cache_clear()
    try:
        store = dep_get_backend_store()
    finally:
        get_settings.cache_clear()

    store.create_syllabus_document(
        doc_id="doc-math",
        filename="calculus.md",
        subject="高等数学",
        items=[
            SyllabusItemDTO(
                id="syl-limit-1",
                document_id="doc-math",
                title="函数极限精练",
                subject="高等数学",
                estimated_lessons=1,
                source_ref="第1章 p.3-12",
            )
        ],
    )

    llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_pull",
                            name="pull_syllabus_tasks",
                            arguments={"limit": 3, "subject": "高数"},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=100, completion_tokens=20, total_tokens=120, latency_ms=10.0, model="mock"),
            ),
            (
                ToolTurnResponse(
                    content=None,
                    tool_calls=[
                        ToolCallDTO(
                            id="call_assign_syl",
                            name="assign_course",
                            arguments={
                                "day_of_week": 2,
                                "slot_index": 1,
                                "subject": "高等数学",
                                "task_detail": "函数极限精练",
                                "source_ref": "第1章 p.3-12",
                                "syllabus_item_id": "syl-limit-1",
                            },
                        )
                    ],
                ),
                UsageStats(prompt_tokens=160, completion_tokens=25, total_tokens=185, latency_ms=15.0, model="mock"),
            ),
            (
                ToolTurnResponse(content="已从大纲任务池拉取并安排高数任务。", tool_calls=[]),
                UsageStats(prompt_tokens=190, completion_tokens=20, total_tokens=210, latency_ms=12.0, model="mock"),
            ),
        ]
    )

    events = [
        ev
        async for ev in run_chat_edit(
            session_id="sess-syl",
            user_message="从高数大纲里抽一个任务安排到周二第一节",
            state=create_default_schedule_state(),
            llm_client=llm,
            store=store,
        )
    ]
    pull_results = [
        ev.tool_result
        for ev in events
        if ev.event == "tool_result" and ev.tool_name == "pull_syllabus_tasks"
    ]
    assert len(pull_results) == 1
    assert pull_results[0] is not None
    assert pull_results[0]["ok"] is True
    assert pull_results[0]["count"] >= 1
    assert any(t["id"] == "syl-limit-1" for t in pull_results[0]["tasks"])

    assert events[-1].event == "proposal"
    proposal = events[-1].proposal
    assert proposal is not None
    assert proposal.referenced_syllabus_item_ids == ["syl-limit-1"]
    assert proposal.proposed_state.assignments[0].syllabus_item_id == "syl-limit-1"


@pytest.mark.asyncio
async def test_chat_editor_does_not_leak_tool_turn_narration_and_strips_session_id():
    store = BackendStore(":memory:")
    store.save_chat_message("  sess-padded  ", "user", "hi")
    assert store.get_chat_history("sess-padded") == [{"role": "user", "content": "hi"}]
    assert store.get_chat_history("  sess-padded ") == [{"role": "user", "content": "hi"}]
    assert store.get_chat_history("   ") == []

    narration_llm = ScriptedToolMockLLMClient(
        [
            (
                ToolTurnResponse(
                    content="让我先尝试在周三第1节安排数学课…",
                    tool_calls=[
                        ToolCallDTO(
                            id="call_assign_narr",
                            name="assign_course",
                            arguments={"day_of_week": 3, "slot_index": 1, "subject": "高等数学"},
                        )
                    ],
                ),
                UsageStats(prompt_tokens=60, completion_tokens=15, total_tokens=75, model="mock"),
            ),
            (
                ToolTurnResponse(content="", tool_calls=[]),
                UsageStats(prompt_tokens=80, completion_tokens=5, total_tokens=85, model="mock"),
            ),
        ]
    )

    result = await execute_chat_edit(
        session_id="sess-no-leak",
        user_message="周三第1节排高数",
        state=create_default_schedule_state(),
        llm_client=narration_llm,
        store=store,
    )
    assert result.proposal is not None
    assert "让我先尝试" not in result.reply
    assert "高等数学" in result.reply
    store.close()

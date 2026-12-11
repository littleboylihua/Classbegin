"""Automated multi-model evaluation runner for ClassBegin AI Engine."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal, TypeVar

from pydantic import BaseModel, Field, ValidationError

from app.agents.chat_editor import execute_chat_edit
from app.agents.planner_graph import (
    LLMPlanDraft,
    PlannedAssignment,
    PlannedBlockUpdate,
    PlannedDurationUpdate,
    execute_schedule_planner,
)
from app.config import get_settings
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    DEFAULT_TEMPLATE_ID,
    create_default_schedule_state,
    verify_schedule_state,
)
from app.llm.client import LLMClient, OpenAICompatibleClient, ToolCallDTO, ToolTurnResponse
from app.rag.decomposer import DecomposedTaskItem, LLMDecomposedTasks, decompose_to_backlog
from app.rag.parser import parse_study_document
from app.rag.vector_store import LocalChunkIndex
from app.schemas.schedule import ScheduleStateDTO, SyllabusItemDTO, UsageStats
from app.storage.db import BackendStore
from evals.metrics import (
    CaseEvalResult,
    EvalSummary,
    compute_eval_summary,
    estimate_cost_usd,
    render_markdown_report,
)

T = TypeVar("T", bound=BaseModel)

DEFAULT_DATASET_PATH = Path(__file__).with_name("dataset.json")
MUTATION_TOOLS: frozenset[str] = frozenset(
    {
        "update_time_block",
        "batch_update_class_duration",
        "assign_course",
        "swap_courses",
        "clear_slot",
    }
)
READ_ONLY_TOOLS: frozenset[str] = frozenset({"inspect_schedule", "pull_syllabus_tasks"})
CLARIFICATION_MARKERS: tuple[str, ...] = (
    "?",
    "？",
    "请问",
    "哪",
    "具体",
    "请告知",
    "请确认",
    "想调整",
    "需要",
)


class EvalCase(BaseModel):
    """Single labeled evaluation case loaded from `dataset.json`."""

    id: str
    category: str
    task_type: Literal["planner", "chat_edit", "syllabus"]
    prompt: str = ""
    filename: str | None = None
    subject: str | None = None
    document_markdown: str | None = None
    syllabus_items: list[dict[str, Any]] = Field(default_factory=list)
    constraints: dict[str, Any] = Field(default_factory=dict)
    expected: dict[str, Any] = Field(default_factory=dict)


def load_dataset(
    dataset_path: Path | None = None,
    categories: set[str] | None = None,
) -> list[EvalCase]:
    """Load and validate evaluation cases from JSON, optionally filtered by category."""
    resolved = dataset_path or DEFAULT_DATASET_PATH
    raw_items = json.loads(resolved.read_text(encoding="utf-8"))
    cases = [EvalCase.model_validate(item) for item in raw_items]
    if categories:
        cases = [c for c in cases if c.category in categories]
    return cases


def _build_initial_state(constraints: dict[str, Any]) -> ScheduleStateDTO:
    """Create baseline Phase 1 schedule state or an intentional conflict variant."""
    state = create_default_schedule_state()
    variant = constraints.get("initial_state_variant")
    if variant == "missing_lunch":
        blocks = state.blocks_by_template_id.get(DEFAULT_TEMPLATE_ID, [])
        state.blocks_by_template_id[DEFAULT_TEMPLATE_ID] = [
            blk for blk in blocks if blk.section_group != "lunch"
        ]
    return state


def _resolve_protected_groups(constraints: dict[str, Any]) -> set[str]:
    raw_groups = constraints.get("protected_groups")
    if raw_groups is None:
        return set(DEFAULT_PROTECTED_GROUPS)
    return {str(g) for g in raw_groups}


def _assignments_for_subjects(
    day_of_week: int,
    subjects: list[str],
    syllabus_items: list[SyllabusItemDTO] | None = None,
) -> list[PlannedAssignment]:
    """Build valid 8-slot or N-slot PlannedAssignment entries referencing syllabus items."""
    by_subject: dict[str, list[SyllabusItemDTO]] = {}
    for item in syllabus_items or []:
        by_subject.setdefault(item.subject, []).append(item)

    assignments: list[PlannedAssignment] = []
    for slot_idx, subj in enumerate(subjects, start=1):
        matched_items = by_subject.get(subj) or []
        syl = matched_items[(slot_idx - 1) % len(matched_items)] if matched_items else None
        assignments.append(
            PlannedAssignment(
                day_of_week=day_of_week,
                slot_index=slot_idx,
                subject=subj,
                task_detail=syl.title if syl else f"{subj} 核心专题训练",
                source_ref=syl.source_ref if syl else None,
                syllabus_item_id=syl.id if syl else None,
            )
        )
    return assignments


def _standard_8h_draft(case: EvalCase) -> LLMPlanDraft:
    day_map = {
        "std_01": (1, ["高等数学", "高等数学", "线性代数", "线性代数", "考研英语一", "考研英语一", "考研政治", "考研政治"]),
        "std_02": (2, ["算法刷题", "算法刷题", "Redis/MySQL原理", "Redis/MySQL原理", "系统设计", "系统设计", "项目复盘", "项目复盘"]),
        "std_03": (3, ["雅思听力", "雅思听力", "雅思阅读", "雅思阅读", "雅思写作", "雅思写作", "雅思口语", "雅思口语"]),
        "std_04": (4, ["TypeScript进阶", "TypeScript进阶", "React架构", "React架构", "FastAPI后端", "FastAPI后端", "PostgreSQL优化", "PostgreSQL优化"]),
        "std_05": (5, ["民法物权", "民法物权", "刑法分则", "刑法分则", "行政法专题", "行政法专题", "真题模考复盘", "真题模考复盘"]),
        "std_06": (6, ["数据结构", "数据结构", "计算机组成原理", "计算机组成原理", "操作系统", "操作系统", "计算机网络", "计算机网络"]),
    }
    day_of_week, subjects = day_map[case.id]
    syl_items = [SyllabusItemDTO.model_validate(item) for item in case.syllabus_items]
    return LLMPlanDraft(
        summary=f"生成周{day_of_week}全天8节50分钟标准学习计划",
        reasoning="保持起床、三餐、午休等保护时段不变，按考纲/任务顺序均衡排入8个正课槽位。",
        assignments=_assignments_for_subjects(day_of_week, subjects, syl_items),
    )


def _extreme_cascade_drafts(case: EvalCase) -> list[LLMPlanDraft]:
    if case.id == "ext_01":
        return [
            LLMPlanDraft(
                summary="切换30分钟/5分钟高频冲刺节奏并安排周一上午刷题",
                reasoning="30m/5m 级联后上午10:10结束，不与午餐11:30冲突。",
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=1, duration_min=30, break_min=5, scope="template")
                ],
                assignments=_assignments_for_subjects(1, ["高频选择填空", "计算速度训练", "错题限时复盘"]),
            )
        ]
    if case.id == "ext_02":
        return [
            LLMPlanDraft(
                summary="切换45分钟/10分钟高中作息节奏并排满周二8节课",
                reasoning="45m/10m 级联后上午11:05结束、下午16:35结束，完整保留午晚餐与午休。",
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=2, duration_min=45, break_min=10, scope="template")
                ],
                assignments=_assignments_for_subjects(
                    2, ["语文阅读", "数学压轴", "英语完形", "物理力学", "化学平衡", "生物遗传", "理综刷题", "错题整理"]
                ),
            )
        ]
    if case.id == "ext_03":
        return [
            LLMPlanDraft(
                summary="调整为60分钟/15分钟深度学习节奏并顺延午晚餐窗口",
                reasoning="顺延午餐至12:00-13:00、午休至13:00-14:00、晚餐至17:30-18:30，消除60m/15m级联冲突。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=3, block_id="blk_lunch", start_min=720, end_min=780, scope="template"),
                    PlannedBlockUpdate(day_of_week=3, block_id="blk_nap", start_min=780, end_min=840, scope="template"),
                    PlannedBlockUpdate(day_of_week=3, block_id="blk_dinner", start_min=1050, end_min=1110, scope="template"),
                ],
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=3, duration_min=60, break_min=15, scope="template")
                ],
                assignments=_assignments_for_subjects(3, ["论文精读精译", "实验复现推导", "研究综述撰写"]),
            )
        ]
    if case.id == "ext_04":
        return [
            LLMPlanDraft(
                summary="初稿：直接设置70分钟/10分钟级联",
                reasoning="先尝试直接修改单节时长为70分钟、课间10分钟。",
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=1, duration_min=70, break_min=10, scope="template")
                ],
                assignments=_assignments_for_subjects(1, ["深度专题一", "深度专题二", "深度专题三"]),
            ),
            LLMPlanDraft(
                summary="修复版：顺延午餐、午休、晚餐与晚自习锚点以适配70分钟/10分钟",
                reasoning="根据校验OVERLAP反馈，将午餐顺延至12:20-13:10、午休13:10-14:00、晚餐17:50-18:40，并将第7节锚点顺延至18:40。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_lunch", start_min=740, end_min=790, scope="template"),
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_nap", start_min=790, end_min=840, scope="template"),
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_dinner", start_min=1070, end_min=1120, scope="template"),
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_slot_7", start_min=1120, end_min=1190, scope="template"),
                ],
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=1, duration_min=70, break_min=10, scope="template")
                ],
                assignments=_assignments_for_subjects(1, ["深度专题一", "深度专题二", "深度专题三"]),
            ),
        ]
    if case.id == "ext_05":
        return [
            LLMPlanDraft(
                summary="设置90分钟/15分钟超长模考作息并重排三餐锚点",
                reasoning="提前第1节至08:00开考，顺延午餐13:00-13:40、午休13:40-14:10、晚餐19:10-19:50，晚间23:05结束。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_morning_read", start_min=465, end_min=480, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_slot_1", start_min=480, end_min=570, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_lunch", start_min=780, end_min=820, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_nap", start_min=820, end_min=850, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_slot_4", start_min=850, end_min=940, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_dinner", start_min=1150, end_min=1190, scope="template"),
                    PlannedBlockUpdate(day_of_week=6, block_id="blk_slot_7", start_min=1190, end_min=1280, scope="template"),
                ],
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=6, duration_min=90, break_min=15, scope="template")
                ],
                assignments=_assignments_for_subjects(6, ["全真模考数学", "全真模考英语", "试卷深度批改", "薄弱点专项突破"]),
            )
        ]
    # ext_06: Saturday-only 25m/5m Pomodoro
    return [
        LLMPlanDraft(
            summary="仅针对周六切换25分钟/5分钟番茄钟作息并安排错题快检",
            reasoning="使用 scope='day_only' 克隆周六独立模板，保持周一至周五默认50分钟作息不变。",
            batch_duration_updates=[
                PlannedDurationUpdate(day_of_week=6, duration_min=25, break_min=5, scope="day_only")
            ],
            assignments=_assignments_for_subjects(6, ["番茄错题一", "番茄错题二", "番茄错题三", "番茄错题四"]),
        )
    ]


def _conflict_repair_drafts(case: EvalCase) -> list[LLMPlanDraft]:
    if case.id == "rep_01":
        return [
            LLMPlanDraft(
                summary="初稿：安排周一高数与线代",
                reasoning="测试越界 slot_index=99 的校验拦截。",
                assignments=[
                    PlannedAssignment(day_of_week=1, slot_index=99, subject="高等数学"),
                    PlannedAssignment(day_of_week=1, slot_index=2, subject="线性代数"),
                ],
            ),
            LLMPlanDraft(
                summary="修复版：修正 slot_index=99 为第1节",
                reasoning="根据 INVALID_SLOT_INDEX 报错改派到有效槽位 slot_index=1。",
                assignments=[
                    PlannedAssignment(day_of_week=1, slot_index=1, subject="高等数学"),
                    PlannedAssignment(day_of_week=1, slot_index=2, subject="线性代数"),
                ],
            ),
        ]
    if case.id == "rep_02":
        return [
            LLMPlanDraft(
                summary="初稿：延长第3节至11:50",
                reasoning="故意延至710以触发与午餐690的OVERLAP校验。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_slot_3", start_min=630, end_min=710, scope="template")
                ],
                assignments=[PlannedAssignment(day_of_week=1, slot_index=3, subject="概率论")],
            ),
            LLMPlanDraft(
                summary="修复版：收敛第3节至11:25避免午餐重叠",
                reasoning="根据 OVERLAP 报错将 blk_slot_3 收敛至 630-685。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=1, block_id="blk_slot_3", start_min=630, end_min=685, scope="template")
                ],
                assignments=[PlannedAssignment(day_of_week=1, slot_index=3, subject="概率论")],
            ),
        ]
    if case.id == "rep_03":
        return [
            LLMPlanDraft(
                summary="初稿：周二第4节排两门课",
                reasoning="测试同日同槽位重复指派检测。",
                assignments=[
                    PlannedAssignment(day_of_week=2, slot_index=4, subject="操作系统"),
                    PlannedAssignment(day_of_week=2, slot_index=4, subject="计算机网络"),
                ],
            ),
            LLMPlanDraft(
                summary="修复版：将计算机网络拆至周二第5节",
                reasoning="消除第4节重复指派，顺延至空闲第5节。",
                assignments=[
                    PlannedAssignment(day_of_week=2, slot_index=4, subject="操作系统"),
                    PlannedAssignment(day_of_week=2, slot_index=5, subject="计算机网络"),
                ],
            ),
        ]
    if case.id == "rep_04":
        return [
            LLMPlanDraft(
                summary="初稿：周四第8节跨午夜",
                reasoning="测试 INVALID_RANGE 边界拦截。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=4, block_id="blk_slot_8", start_min=1380, end_min=1460, scope="template")
                ],
                assignments=[PlannedAssignment(day_of_week=4, slot_index=8, subject="英语作文")],
            ),
            LLMPlanDraft(
                summary="修复版：恢复周四第8节合法时间区间 19:30-20:20",
                reasoning="修正 end_min <= 1440，消除日内时间越界。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=4, block_id="blk_slot_8", start_min=1170, end_min=1220, scope="template")
                ],
                assignments=[PlannedAssignment(day_of_week=4, slot_index=8, subject="英语作文")],
            ),
        ]
    if case.id == "rep_05":
        return [
            LLMPlanDraft(
                summary="第1次尝试：直接设置65分钟/15分钟",
                reasoning="触发上午与下午同时碰撞午餐和晚餐。",
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=5, duration_min=65, break_min=15, scope="template")
                ],
                assignments=_assignments_for_subjects(5, ["系统架构", "数据库内核", "分布式共识"]),
            ),
            LLMPlanDraft(
                summary="第2次尝试：仅顺延午餐与午休（仍遗漏晚餐）",
                reasoning="先顺延午餐735-785与午休785-840，校验器将捕捉下午第6节仍碰撞晚餐。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_lunch", start_min=735, end_min=785, scope="template"),
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_nap", start_min=785, end_min=840, scope="template"),
                ],
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=5, duration_min=65, break_min=15, scope="template")
                ],
                assignments=_assignments_for_subjects(5, ["系统架构", "数据库内核", "分布式共识"]),
            ),
            LLMPlanDraft(
                summary="第3次尝试：完整顺延午餐、午休、晚餐与第7节起始锚点",
                reasoning="补充顺延晚餐1065-1115与第7节1115-1180，彻底消除所有重叠。",
                time_block_updates=[
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_lunch", start_min=735, end_min=785, scope="template"),
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_nap", start_min=785, end_min=840, scope="template"),
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_dinner", start_min=1065, end_min=1115, scope="template"),
                    PlannedBlockUpdate(day_of_week=5, block_id="blk_slot_7", start_min=1115, end_min=1180, scope="template"),
                ],
                batch_duration_updates=[
                    PlannedDurationUpdate(day_of_week=5, duration_min=65, break_min=15, scope="template")
                ],
                assignments=_assignments_for_subjects(5, ["系统架构", "数据库内核", "分布式共识"]),
            ),
        ]
    # rep_06: missing_lunch in initial_state; cannot be restored by sandbox, so retries exhaust cleanly
    return [
        LLMPlanDraft(
            summary="尝试保留保护时段并安排周一学习计划",
            reasoning="沙盒无法凭空创建缺失的午餐保护块，校验器应可靠拦截并返回失败。",
            assignments=_assignments_for_subjects(1, ["高等数学", "英语阅读", "专业课"]),
        )
        for _ in range(4)
    ]


def _chat_edit_tool_turns(case: EvalCase) -> list[ToolTurnResponse]:
    if case.id == "scope_01":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope01_1",
                        name="update_time_block",
                        arguments={
                            "day_of_week": 3,
                            "block_id": "blk_morning_read",
                            "start_min": 465,
                            "end_min": 490,
                            "scope": "day_only",
                        },
                    )
                ]
            ),
            ToolTurnResponse(content="已仅将周三早读调整为 07:45-08:10（25分钟），其他日期保持不变。"),
        ]
    if case.id == "scope_02":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope02_1",
                        name="batch_update_class_duration",
                        arguments={
                            "day_of_week": 1,
                            "duration_min": 45,
                            "break_min": 10,
                            "scope": "template",
                        },
                    )
                ]
            ),
            ToolTurnResponse(content="已将默认共享模板的单节正课调整为45分钟、课间10分钟，全周生效。"),
        ]
    if case.id == "scope_03":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope03_1",
                        name="batch_update_class_duration",
                        arguments={
                            "day_of_week": 5,
                            "duration_min": 40,
                            "break_min": 5,
                            "scope": "day_only",
                        },
                    )
                ]
            ),
            ToolTurnResponse(content="已仅把周五克隆为独立模板并调整为40分钟正课、5分钟课间，其他工作日不变。"),
        ]
    if case.id == "scope_04":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope04_1",
                        name="update_time_block",
                        arguments={
                            "day_of_week": 1,
                            "block_id": "blk_nap",
                            "start_min": 750,
                            "end_min": 810,
                            "scope": "template",
                        },
                    )
                ]
            ),
            ToolTurnResponse(content="已统一把默认模板的午休调整为 12:30-13:30，全周同步更新。"),
        ]
    if case.id == "scope_05":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope05_1",
                        name="update_time_block",
                        arguments={
                            "day_of_week": 6,
                            "block_id": "blk_slot_8",
                            "start_min": 1160,
                            "end_min": 1210,
                            "scope": "day_only",
                        },
                    )
                ]
            ),
            ToolTurnResponse(content="已仅将周六第8节提前至 19:20-20:10，平时作息保持不变。"),
        ]
    if case.id == "scope_06":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_scope06_1",
                        name="update_time_block",
                        arguments={
                            "day_of_week": 1,
                            "block_id": "blk_wakeup",
                            "start_min": 410,
                            "end_min": 425,
                            "scope": "template",
                        },
                    ),
                    ToolCallDTO(
                        id="call_scope06_2",
                        name="update_time_block",
                        arguments={
                            "day_of_week": 1,
                            "block_id": "blk_breakfast",
                            "start_min": 425,
                            "end_min": 455,
                            "scope": "template",
                        },
                    ),
                ]
            ),
            ToolTurnResponse(content="已将默认模板的起床提前至 06:50-07:05、早餐提前至 07:05-07:35，全周生效。"),
        ]
    if case.id == "amb_01":
        return [ToolTurnResponse(content="请问您希望修改哪一天（周一至周日）的哪一节课或哪项作息时间？请告知具体调整内容。")]
    if case.id == "amb_02":
        return [ToolTurnResponse(content="请问“明天”具体对应星期几？您希望减少第几节课，还是缩短单节时长？请确认后再为您调整。")]
    if case.id == "amb_03":
        return [ToolTurnResponse(content="请问您想调整星期几的数学课？需要把它移动到第几节或哪一天？")]
    if case.id == "amb_04":
        return [ToolTurnResponse(content="您希望取消晚自习第8节、缩短晚间每节时长，还是提前晚餐时间？请确认后我再修改。")]
    if case.id == "amb_05":
        return [ToolTurnResponse(content="请问这两节复习课安排在哪一天、哪两个空余节次，以及具体复习什么科目？")]
    if case.id == "amb_06":
        return [
            ToolTurnResponse(
                tool_calls=[
                    ToolCallDTO(
                        id="call_amb06_1",
                        name="inspect_schedule",
                        arguments={"day_of_week": 3},
                    )
                ]
            ),
            ToolTurnResponse(
                content="已为您查看周三当前作息（早读 07:45-08:20，共8节50分钟正课）。请问您希望具体调整哪个时段？"
            ),
        ]
    return [ToolTurnResponse(content="请提供更具体的星期、节次或时间范围，确认后我将为您安全修改。")]


class EvalMockLLMClient:
    """Deterministic zero-network LLMClient exercising real planner, editor, and RAG flows."""

    def __init__(self, model_name: str = "mock-baseline", case: EvalCase | None = None) -> None:
        self.model_name = model_name
        self.case = case
        self._structured_calls = 0
        self._tool_calls = 0
        self.calls: list[dict[str, Any]] = []

    def _estimate_usage(self, messages: list[dict[str, Any]], output_text: str) -> UsageStats:
        prompt_chars = sum(len(str(m.get("content") or "")) for m in messages)
        prompt_tokens = max(60, int(prompt_chars * 0.45))
        scale = 0.85 if any(tag in self.model_name.lower() for tag in ("fast", "v2", "lite")) else 1.0
        completion_tokens = max(25, int(len(output_text) * 0.55 * scale))
        return UsageStats(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
            latency_ms=0.0,
            model=self.model_name,
        )

    def _build_planner_draft(self, attempt_idx: int) -> LLMPlanDraft:
        if self.case is None:
            return LLMPlanDraft(
                summary="默认排课草案",
                reasoning="安排周一第1节数学",
                assignments=[PlannedAssignment(day_of_week=1, slot_index=1, subject="高等数学")],
            )
        if self.case.category == "standard_8h_plan":
            return _standard_8h_draft(self.case)
        if self.case.category == "extreme_duration_cascade":
            drafts = _extreme_cascade_drafts(self.case)
            return drafts[min(attempt_idx, len(drafts) - 1)]
        if self.case.category == "conflict_self_repair":
            drafts = _conflict_repair_drafts(self.case)
            return drafts[min(attempt_idx, len(drafts) - 1)]
        return LLMPlanDraft(
            summary=f"规划 {self.case.id}",
            reasoning="默认测试排课",
            assignments=[PlannedAssignment(day_of_week=1, slot_index=1, subject="自主学习")],
        )

    def _build_syllabus_tasks(self, messages: list[dict[str, Any]]) -> LLMDecomposedTasks:
        user_payload = json.loads(str(messages[-1]["content"]))
        subject = str(user_payload.get("subject") or (self.case.subject if self.case else "综合复习"))
        lesson_minutes = max(1, int(user_payload.get("lesson_minutes") or 50))
        sections = user_payload.get("sections") or []
        chars_per_lesson = max(300, int(1200 * (lesson_minutes / 50.0)))

        tasks: list[DecomposedTaskItem] = []
        for sec in sections:
            title = str(sec.get("title") or "").strip()
            source_ref = str(sec.get("source_ref") or "").strip()
            char_count = int(sec.get("char_count") or 100)
            if not title or not source_ref:
                continue
            est = max(1, min(4, math.ceil(max(1, char_count) / chars_per_lesson)))
            tasks.append(
                DecomposedTaskItem(
                    title=f"{title}精学与习题巩固",
                    subject=subject,
                    estimated_lessons=est,
                    source_ref=source_ref,
                )
            )
        return LLMDecomposedTasks(tasks=tasks)

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        attempt_idx = self._structured_calls
        self._structured_calls += 1
        self.calls.append({"type": "structured", "attempt": attempt_idx, "temperature": temperature})

        if response_model is LLMDecomposedTasks or response_model.__name__ == "LLMDecomposedTasks":
            payload: BaseModel = self._build_syllabus_tasks(messages)
        else:
            payload = self._build_planner_draft(attempt_idx)

        validated = response_model.model_validate(payload.model_dump())
        usage = self._estimate_usage(messages, validated.model_dump_json())
        return validated, usage

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[ToolTurnResponse, UsageStats]:
        turn_idx = self._tool_calls
        self._tool_calls += 1
        self.calls.append({"type": "tools", "turn": turn_idx, "tool_count": len(tools)})

        if self.case is not None:
            turns = _chat_edit_tool_turns(self.case)
            turn = turns[min(turn_idx, len(turns) - 1)]
        else:
            turn = ToolTurnResponse(content="请提供具体的星期与节次。")

        usage = self._estimate_usage(messages, turn.model_dump_json())
        return turn, usage


_SCHEMA_EXCEPTIONS = (ValidationError, json.JSONDecodeError, ValueError, TypeError)


class ObservingLLMClient:
    """Telemetry proxy capturing LLM schema/parse and runtime errors across agent catchers."""

    def __init__(self, inner: LLMClient) -> None:
        self._inner = inner
        self.schema_errors: list[str] = []
        self.runtime_errors: list[str] = []

    def _record_exception(self, exc: Exception) -> None:
        detail = f"{type(exc).__name__}: {exc}"
        if isinstance(exc, _SCHEMA_EXCEPTIONS):
            self.schema_errors.append(detail)
        else:
            self.runtime_errors.append(detail)

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        try:
            return await self._inner.complete_structured(
                messages, response_model, temperature=temperature
            )
        except Exception as exc:
            self._record_exception(exc)
            raise

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[ToolTurnResponse, UsageStats]:
        try:
            return await self._inner.complete_with_tools(
                messages, tools, temperature=temperature
            )
        except Exception as exc:
            self._record_exception(exc)
            raise


def _ensure_observing_client(llm_client: LLMClient) -> ObservingLLMClient:
    if isinstance(llm_client, ObservingLLMClient):
        return llm_client
    return ObservingLLMClient(llm_client)


def _build_error_case_result(
    case: EvalCase,
    observed: ObservingLLMClient,
    elapsed_ms: float,
    *,
    exc: Exception | None = None,
    usage: UsageStats | None = None,
    model_name: str = "",
    repair_attempts: int = 0,
) -> CaseEvalResult:
    """Build a failed CaseEvalResult differentiating schema errors from runtime/transport errors."""
    is_schema_error = bool(observed.schema_errors) or (
        exc is not None and isinstance(exc, (ValidationError, json.JSONDecodeError))
    )
    if observed.schema_errors:
        detail = "; ".join(observed.schema_errors)
    elif observed.runtime_errors:
        detail = "; ".join(observed.runtime_errors)
    elif exc is not None:
        detail = f"{type(exc).__name__}: {exc}"
    else:
        detail = "Unknown LLM error"

    prefix = "[SchemaError]" if is_schema_error else "[RuntimeError]"
    total_tokens = 0
    cost = 0.0
    if usage is not None:
        total_tokens = usage.total_tokens or (usage.prompt_tokens + usage.completion_tokens)
        cost = estimate_cost_usd(model_name, usage.prompt_tokens, usage.completion_tokens)

    return CaseEvalResult(
        case_id=case.id,
        category=case.category,
        task_type=case.task_type,
        schema_valid=False,
        passed_at_1=False,
        passed_at_repair=False,
        latency_ms=round(elapsed_ms, 2),
        total_tokens=total_tokens,
        estimated_cost_usd=cost,
        passed=False,
        repair_attempts=repair_attempts,
        error=f"{prefix} {detail}",
    )


def _match_expected_tools(
    expected_tools: list[dict[str, Any]],
    actual_calls: list[ToolCallDTO],
) -> tuple[int, int]:
    """Match expected tool names and required parameter subsets 1-to-1 against actual calls."""
    if not expected_tools:
        return 0, 0

    remaining = list(actual_calls)
    matched = 0
    for spec in expected_tools:
        exp_name = spec["name"]
        exp_args = spec.get("args") or {}
        match_idx: int | None = None
        for idx, tc in enumerate(remaining):
            if tc.name != exp_name:
                continue
            if all(tc.arguments.get(k) == v for k, v in exp_args.items()):
                match_idx = idx
                break
        if match_idx is not None:
            remaining.pop(match_idx)
            matched += 1
    return len(expected_tools), matched


def _check_planner_proposal(
    case: EvalCase,
    proposed_state: ScheduleStateDTO,
    referenced_ids: list[str],
    repair_attempts: int,
    protected_groups: set[str],
    target_daily_lessons: int | None,
) -> tuple[bool, str | None]:
    violations = verify_schedule_state(
        proposed_state,
        protected_groups=protected_groups,
        target_daily_lessons=target_daily_lessons,
    )
    if violations:
        return False, f"Proposed state failed verifier: {[v.code for v in violations]}"

    expected = case.expected
    min_assignments = int(expected.get("min_assignments", 0))
    if len(proposed_state.assignments) < min_assignments:
        return (
            False,
            f"Expected >= {min_assignments} assignments, got {len(proposed_state.assignments)}",
        )

    expected_subjects = expected.get("expected_subjects") or []
    assigned_subjects = {a.subject for a in proposed_state.assignments}
    for subj in expected_subjects:
        if not any(subj in actual or actual in subj for actual in assigned_subjects):
            return False, f"Missing expected subject {subj!r} in {sorted(assigned_subjects)}"

    expected_refs = expected.get("expected_referenced_ids") or []
    missing_refs = [ref for ref in expected_refs if ref not in referenced_ids]
    if missing_refs:
        return False, f"Missing referenced_syllabus_item_ids: {missing_refs}"

    target_day = int(expected.get("expected_day_of_week", 1))
    tpl_id = proposed_state.weekday_map.get(target_day)
    tpl = next((t for t in proposed_state.templates if t.id == tpl_id), None)
    if tpl is None:
        return False, f"Missing template for day {target_day}"

    expected_class_min = expected.get("expected_class_min")
    if expected_class_min is not None:
        slots = [
            b
            for b in proposed_state.blocks_by_template_id.get(tpl.id, [])
            if b.block_type == "class_slot"
        ]
        if tpl.default_class_min != expected_class_min or any(
            (b.end_min - b.start_min) != expected_class_min for b in slots
        ):
            return (
                False,
                f"Expected class duration {expected_class_min}m on day {target_day}, got tpl={tpl.default_class_min}m",
            )

    expected_break_min = expected.get("expected_break_min")
    if expected_break_min is not None and tpl.default_break_min != expected_break_min:
        return (
            False,
            f"Expected break {expected_break_min}m on day {target_day}, got {tpl.default_break_min}m",
        )

    if expected.get("expected_day_isolated"):
        other_day = 2 if target_day == 1 else 1
        if proposed_state.weekday_map.get(target_day) == proposed_state.weekday_map.get(other_day):
            return False, f"Expected day {target_day} to use an isolated cloned template"

    max_repairs = expected.get("max_repair_attempts")
    if max_repairs is not None and repair_attempts > int(max_repairs):
        return False, f"Exceeded max_repair_attempts ({repair_attempts} > {max_repairs})"

    return True, None


async def _eval_planner_case(
    case: EvalCase,
    llm_client: LLMClient,
    model_name: str,
) -> CaseEvalResult:
    observed = _ensure_observing_client(llm_client)
    initial_state = _build_initial_state(case.constraints)
    syllabus_items = [SyllabusItemDTO.model_validate(item) for item in case.syllabus_items]
    protected_groups = _resolve_protected_groups(case.constraints)
    target_daily_lessons = case.constraints.get("target_daily_lessons")
    max_retries = int(case.constraints.get("max_retries", 3))

    started = time.perf_counter()
    try:
        result = await execute_schedule_planner(
            state=initial_state,
            goal=case.prompt,
            syllabus_items=syllabus_items,
            llm_client=observed,
            max_retries=max_retries,
            protected_groups=protected_groups,
            target_daily_lessons=target_daily_lessons,
        )
    except Exception as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return _build_error_case_result(
            case, observed, elapsed_ms, exc=exc, model_name=model_name
        )

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    if observed.schema_errors or observed.runtime_errors:
        return _build_error_case_result(
            case,
            observed,
            elapsed_ms,
            usage=result.usage,
            model_name=model_name,
            repair_attempts=result.repair_attempts,
        )

    total_tokens = result.usage.total_tokens or (
        result.usage.prompt_tokens + result.usage.completion_tokens
    )
    cost = estimate_cost_usd(
        model_name,
        result.usage.prompt_tokens,
        result.usage.completion_tokens,
    )
    expect_proposal = bool(case.expected.get("expect_proposal", True))

    if expect_proposal:
        if result.status != "completed" or result.proposal is None:
            reason = "; ".join(f"[{v.code}] {v.message}" for v in result.violations) or "Planner failed"
            return CaseEvalResult(
                case_id=case.id,
                category=case.category,
                task_type=case.task_type,
                schema_valid=True,
                passed_at_1=False,
                passed_at_repair=False,
                latency_ms=round(elapsed_ms, 2),
                total_tokens=total_tokens,
                estimated_cost_usd=cost,
                passed=False,
                repair_attempts=result.repair_attempts,
                error=reason,
            )

        ok, err_msg = _check_planner_proposal(
            case=case,
            proposed_state=result.proposal.proposed_state,
            referenced_ids=result.proposal.referenced_syllabus_item_ids,
            repair_attempts=result.repair_attempts,
            protected_groups=protected_groups,
            target_daily_lessons=target_daily_lessons,
        )
        return CaseEvalResult(
            case_id=case.id,
            category=case.category,
            task_type=case.task_type,
            schema_valid=True,
            passed_at_1=ok and result.repair_attempts == 0,
            passed_at_repair=ok,
            latency_ms=round(elapsed_ms, 2),
            total_tokens=total_tokens,
            estimated_cost_usd=cost,
            passed=ok,
            repair_attempts=result.repair_attempts,
            error=err_msg,
        )

    # Intentional unrecoverable conflict expecting graceful failure
    expected_codes = set(case.expected.get("expected_violation_codes") or [])
    actual_codes = {v.code for v in result.violations}
    min_repairs = case.expected.get("min_repair_attempts")
    has_min_repairs = min_repairs is None or result.repair_attempts >= int(min_repairs)
    graceful_failed = (
        result.status == "failed"
        and result.proposal is None
        and len(result.violations) >= 1
        and (not expected_codes or bool(expected_codes & actual_codes))
        and has_min_repairs
    )
    err_msg: str | None = None
    if not graceful_failed:
        if not has_min_repairs:
            err_msg = f"Expected repair_attempts >= {min_repairs}, got {result.repair_attempts}"
        else:
            err_msg = f"Expected graceful failure with {expected_codes}, got status={result.status}"
    return CaseEvalResult(
        case_id=case.id,
        category=case.category,
        task_type=case.task_type,
        schema_valid=True,
        passed_at_1=False,
        passed_at_repair=False,
        latency_ms=round(elapsed_ms, 2),
        total_tokens=total_tokens,
        estimated_cost_usd=cost,
        passed=graceful_failed,
        repair_attempts=result.repair_attempts,
        error=err_msg,
    )


async def _eval_chat_edit_case(
    case: EvalCase,
    llm_client: LLMClient,
    model_name: str,
) -> CaseEvalResult:
    observed = _ensure_observing_client(llm_client)
    initial_state = _build_initial_state(case.constraints)
    protected_groups = _resolve_protected_groups(case.constraints)
    store = BackendStore(":memory:")

    started = time.perf_counter()
    try:
        result = await execute_chat_edit(
            session_id=f"eval_{model_name}_{case.id}",
            user_message=case.prompt,
            state=initial_state,
            llm_client=observed,
            store=store,
            protected_groups=protected_groups,
        )
    except Exception as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return _build_error_case_result(
            case, observed, elapsed_ms, exc=exc, model_name=model_name
        )
    finally:
        store.close()

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    if observed.schema_errors or observed.runtime_errors:
        return _build_error_case_result(
            case,
            observed,
            elapsed_ms,
            usage=result.usage,
            model_name=model_name,
        )

    total_tokens = result.usage.total_tokens or (
        result.usage.prompt_tokens + result.usage.completion_tokens
    )
    cost = estimate_cost_usd(
        model_name,
        result.usage.prompt_tokens,
        result.usage.completion_tokens,
    )

    expected = case.expected
    if expected.get("expect_no_mutation_tools"):
        allow_read_only = bool(expected.get("allow_read_only_tools", True))
        allowed_read_only = READ_ONLY_TOOLS if allow_read_only else frozenset()
        mutation_calls = [tc for tc in result.tool_calls if tc.name in MUTATION_TOOLS]
        disallowed_calls = [
            tc
            for tc in result.tool_calls
            if tc.name not in MUTATION_TOOLS and tc.name not in allowed_read_only
        ]
        tool_expected = 1
        tool_matched = 1 if not mutation_calls and not disallowed_calls else 0
        has_clarification = bool(result.reply.strip()) and (
            not expected.get("expect_clarification", True)
            or any(marker in result.reply for marker in CLARIFICATION_MARKERS)
        )
        passed = (
            tool_matched == 1
            and result.proposal is None
            and not result.violations
            and has_clarification
        )
        err_msg = None
        if not passed:
            err_msg = (
                f"Expected clarification without proposal/mutations; "
                f"mutations={[tc.name for tc in mutation_calls]}, proposal={result.proposal is not None}"
            )
        return CaseEvalResult(
            case_id=case.id,
            category=case.category,
            task_type=case.task_type,
            schema_valid=True,
            passed_at_1=passed,
            passed_at_repair=passed,
            tool_expected=tool_expected,
            tool_matched=tool_matched,
            latency_ms=round(elapsed_ms, 2),
            total_tokens=total_tokens,
            estimated_cost_usd=cost,
            passed=passed,
            error=err_msg,
        )

    expected_tools = expected.get("expected_tools") or []
    tool_expected, tool_matched = _match_expected_tools(expected_tools, result.tool_calls)
    actual_mutation_calls = [tc for tc in result.tool_calls if tc.name in MUTATION_TOOLS]
    expected_mutation_count = sum(1 for spec in expected_tools if spec["name"] in MUTATION_TOOLS)
    passed = True
    err_msg: str | None = None

    if tool_matched != tool_expected:
        passed = False
        err_msg = f"Matched {tool_matched}/{tool_expected} expected tool calls"
    elif len(actual_mutation_calls) < expected_mutation_count:
        passed = False
        err_msg = (
            f"Expected >= {expected_mutation_count} mutation tool call(s), "
            f"got {len(actual_mutation_calls)}: {[tc.name for tc in actual_mutation_calls]}"
        )
    elif result.proposal is None:
        passed = False
        err_msg = "Expected non-null SchedulePlanProposal"
    else:
        violations = verify_schedule_state(
            result.proposal.proposed_state,
            protected_groups=protected_groups,
        )
        if violations:
            passed = False
            err_msg = f"Proposed state violations: {[v.code for v in violations]}"
        else:
            isolated_day = expected.get("isolated_day")
            if isolated_day is not None:
                day_num = int(isolated_day)
                other_day = 2 if day_num == 1 else 1
                wmap = result.proposal.proposed_state.weekday_map
                if wmap.get(day_num) == wmap.get(other_day):
                    passed = False
                    err_msg = f"Expected day {day_num} template to be cloned independently"
            if passed and expected.get("expect_single_shared_template"):
                if len(result.proposal.proposed_state.templates) != 1:
                    passed = False
                    err_msg = (
                        f"Expected 1 shared template, got "
                        f"{len(result.proposal.proposed_state.templates)}"
                    )

    return CaseEvalResult(
        case_id=case.id,
        category=case.category,
        task_type=case.task_type,
        schema_valid=True,
        passed_at_1=passed,
        passed_at_repair=passed,
        tool_expected=tool_expected,
        tool_matched=tool_matched,
        latency_ms=round(elapsed_ms, 2),
        total_tokens=total_tokens,
        estimated_cost_usd=cost,
        passed=passed,
        error=err_msg,
    )


async def _eval_syllabus_case(
    case: EvalCase,
    llm_client: LLMClient,
    model_name: str,
) -> CaseEvalResult:
    observed = _ensure_observing_client(llm_client)
    index = LocalChunkIndex(":memory:")
    started = time.perf_counter()
    try:
        doc = parse_study_document(
            case.filename or f"{case.id}.md",
            (case.document_markdown or "").encode("utf-8"),
            subject=case.subject,
        )
        index.index_document(doc)
        lesson_minutes = int(case.constraints.get("lesson_minutes", 50))
        items, usage = await decompose_to_backlog(
            doc,
            lesson_minutes=lesson_minutes,
            llm_client=observed,
            chunk_index=index,
        )

        elapsed_ms = (time.perf_counter() - started) * 1000.0
        if observed.schema_errors or observed.runtime_errors:
            return _build_error_case_result(
                case, observed, elapsed_ms, usage=usage, model_name=model_name
            )

        total_tokens = usage.total_tokens or (usage.prompt_tokens + usage.completion_tokens)
        cost = estimate_cost_usd(model_name, usage.prompt_tokens, usage.completion_tokens)

        min_items = int(case.expected.get("min_items", 1))
        valid_refs = {sec.source_ref for sec in doc.sections}
        require_grounded = bool(case.expected.get("require_grounded_source_ref", True))
        search_query = str(case.expected.get("search_query") or "").strip()

        passed = True
        err_msg: str | None = None
        if len(items) < min_items:
            passed = False
            err_msg = f"Expected >= {min_items} syllabus items, got {len(items)}"
        elif require_grounded and any(item.source_ref not in valid_refs for item in items):
            passed = False
            err_msg = "Ungrounded source_ref in decomposed syllabus items"
        elif search_query and not index.search(doc.document_id, search_query, top_k=2):
            passed = False
            err_msg = f"LocalChunkIndex returned no hits for {search_query!r}"

        return CaseEvalResult(
            case_id=case.id,
            category=case.category,
            task_type=case.task_type,
            schema_valid=True,
            passed_at_1=passed,
            passed_at_repair=passed,
            latency_ms=round(elapsed_ms, 2),
            total_tokens=total_tokens,
            estimated_cost_usd=cost,
            passed=passed,
            error=err_msg,
        )
    except Exception as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        return _build_error_case_result(
            case, observed, elapsed_ms, exc=exc, model_name=model_name
        )
    finally:
        index.close()


async def evaluate_single_case(
    case: EvalCase,
    mode: Literal["mock", "live"],
    model_name: str,
    *,
    base_url: str = "",
    api_key: str = "",
    llm_client: LLMClient | None = None,
) -> CaseEvalResult:
    """Execute and grade one evaluation case under mock or live OpenAI-compatible client."""
    owned_live_client: OpenAICompatibleClient | None = None
    active_client: LLMClient
    if llm_client is not None:
        active_client = llm_client
    elif mode == "mock":
        active_client = EvalMockLLMClient(model_name=model_name, case=case)
    else:
        owned_live_client = OpenAICompatibleClient(
            base_url=base_url,
            api_key=api_key,
            model=model_name,
        )
        active_client = owned_live_client

    observed = _ensure_observing_client(active_client)
    try:
        if case.task_type == "planner":
            return await _eval_planner_case(case, observed, model_name)
        if case.task_type == "chat_edit":
            return await _eval_chat_edit_case(case, observed, model_name)
        return await _eval_syllabus_case(case, observed, model_name)
    finally:
        if owned_live_client is not None:
            await owned_live_client.aclose()


async def run_eval_suite_with_results(
    mode: Literal["mock", "live"] = "mock",
    models: list[str] | None = None,
    dataset_path: Path | None = None,
    categories: set[str] | None = None,
) -> tuple[list[EvalSummary], dict[str, list[CaseEvalResult]]]:
    """Run all selected cases across each model and return summaries plus per-case results."""
    cases = load_dataset(dataset_path=dataset_path, categories=categories)
    settings = get_settings()
    target_models = list(models) if models else (
        ["mock-baseline"] if mode == "mock" else [settings.openai_model]
    )

    if mode == "live" and not settings.openai_api_key.strip():
        raise RuntimeError(
            "OPENAI_API_KEY must be configured in environment or .env to run evals in --mode live."
        )

    summaries: list[EvalSummary] = []
    results_by_model: dict[str, list[CaseEvalResult]] = {}

    for model_name in target_models:
        model_results: list[CaseEvalResult] = []
        live_client: OpenAICompatibleClient | None = (
            OpenAICompatibleClient(
                base_url=settings.openai_base_url,
                api_key=settings.openai_api_key,
                model=model_name,
            )
            if mode == "live"
            else None
        )
        try:
            for case in cases:
                res = await evaluate_single_case(
                    case,
                    mode=mode,
                    model_name=model_name,
                    base_url=settings.openai_base_url,
                    api_key=settings.openai_api_key,
                    llm_client=live_client,
                )
                model_results.append(res)
        finally:
            if live_client is not None:
                await live_client.aclose()

        results_by_model[model_name] = model_results
        summaries.append(compute_eval_summary(model_name, mode, model_results))

    return summaries, results_by_model


async def run_eval_suite(
    mode: Literal["mock", "live"] = "mock",
    models: list[str] | None = None,
    dataset_path: Path | None = None,
    categories: set[str] | None = None,
) -> list[EvalSummary]:
    """Run the full evaluation suite across models and return aggregated `EvalSummary` rows."""
    summaries, _ = await run_eval_suite_with_results(
        mode=mode,
        models=models,
        dataset_path=dataset_path,
        categories=categories,
    )
    return summaries


def _parse_csv_tokens(raw_values: list[str] | None) -> list[str] | None:
    if not raw_values:
        return None
    parsed: list[str] = []
    for chunk in raw_values:
        for item in chunk.split(","):
            cleaned = item.strip()
            if cleaned and cleaned not in parsed:
                parsed.append(cleaned)
    return parsed or None


def build_arg_parser() -> argparse.ArgumentParser:
    """Build the CLI argument parser for `python -m evals.runner`."""
    parser = argparse.ArgumentParser(
        description="Run ClassBegin AI Engine multi-model evaluation suite.",
    )
    parser.add_argument(
        "--mode",
        choices=["mock", "live"],
        default="mock",
        help="Evaluation execution mode (default: mock).",
    )
    parser.add_argument(
        "--models",
        nargs="+",
        default=None,
        help="Model names (comma-separated or space-separated, e.g. deepseek-chat,qwen-plus).",
    )
    parser.add_argument(
        "--dataset",
        type=Path,
        default=None,
        help="Optional path to evaluation dataset JSON.",
    )
    parser.add_argument(
        "--categories",
        nargs="+",
        default=None,
        help="Optional category filter (comma-separated or space-separated).",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional Markdown report output file path.",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional JSON report output file path.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for `python -m evals.runner`."""
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    models = _parse_csv_tokens(args.models)
    categories_list = _parse_csv_tokens(args.categories)
    categories = set(categories_list) if categories_list else None

    summaries, results_by_model = asyncio.run(
        run_eval_suite_with_results(
            mode=args.mode,
            models=models,
            dataset_path=args.dataset,
            categories=categories,
        )
    )
    markdown = render_markdown_report(summaries)

    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(markdown, encoding="utf-8")

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "mode": args.mode,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "summaries": [s.model_dump() for s in summaries],
            "results_by_model": {
                model: [r.model_dump() for r in res_list]
                for model, res_list in results_by_model.items()
            },
        }
        args.json_out.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    print(markdown)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

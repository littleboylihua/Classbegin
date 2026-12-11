from __future__ import annotations

import json

import pytest

from app.engine.sandbox import ScheduleSandbox, ScheduleValidationError
from app.engine.verifier import (
    DEFAULT_PROTECTED_GROUPS,
    create_default_schedule_state,
    verify_schedule_state,
)
from app.schemas.schedule import (
    SchedulePlanProposal,
    ScheduleStateDTO,
    ScheduleTemplateDTO,
    TimeBlockDTO,
    WeeklyAssignmentDTO,
)


def test_create_default_schedule_state_matches_phase1_and_passes_verifier():
    state = create_default_schedule_state()

    assert len(state.templates) == 1
    tpl = state.templates[0]
    assert tpl.id == "tpl_default_weekday"
    assert tpl.default_class_min == 50
    assert tpl.default_break_min == 10
    assert tpl.is_default is True

    blocks = state.blocks_by_template_id[tpl.id]
    assert len(blocks) == 14
    class_slots = [b for b in blocks if b.block_type == "class_slot"]
    assert [b.slot_index for b in class_slots] == [1, 2, 3, 4, 5, 6, 7, 8]
    assert state.weekday_map == {day: tpl.id for day in range(1, 8)}

    assert (
        verify_schedule_state(
            state,
            protected_groups=DEFAULT_PROTECTED_GROUPS,
            target_daily_lessons=8,
        )
        == []
    )


def test_verify_missing_template_violations():
    state = create_default_schedule_state()
    state.weekday_map.pop(7)
    state.weekday_map[6] = "tpl_nonexistent"

    violations = verify_schedule_state(state)
    missing = [v for v in violations if v.code == "MISSING_TEMPLATE"]
    assert {v.day_of_week for v in missing} == {6, 7}


def test_verify_invalid_range_via_model_construct():
    state = create_default_schedule_state()
    blocks = state.blocks_by_template_id["tpl_default_weekday"]
    blocks.append(
        TimeBlockDTO.model_construct(
            id="blk_bad_negative",
            template_id="tpl_default_weekday",
            section_group="custom",
            block_type="routine",
            slot_index=None,
            title="负时间",
            start_min=-10,
            end_min=10,
            sort_order=15,
            start_bell_sound=None,
            end_bell_sound=None,
        )
    )
    blocks.append(
        TimeBlockDTO.model_construct(
            id="blk_bad_inverted",
            template_id="tpl_default_weekday",
            section_group="custom",
            block_type="routine",
            slot_index=None,
            title="倒挂时间",
            start_min=1350,
            end_min=1300,
            sort_order=16,
            start_bell_sound=None,
            end_bell_sound=None,
        )
    )
    blocks.append(
        TimeBlockDTO.model_construct(
            id="blk_bad_over_1440",
            template_id="tpl_default_weekday",
            section_group="custom",
            block_type="routine",
            slot_index=None,
            title="超午夜",
            start_min=1400,
            end_min=1450,
            sort_order=17,
            start_bell_sound=None,
            end_bell_sound=None,
        )
    )

    violations = verify_schedule_state(state)
    range_violations = [v for v in violations if v.code == "INVALID_RANGE"]
    bad_ids = {bid for v in range_violations for bid in v.block_ids}
    assert {"blk_bad_negative", "blk_bad_inverted", "blk_bad_over_1440"} <= bad_ids


def test_verify_overlap_sweep_line():
    state = create_default_schedule_state()
    blocks = state.blocks_by_template_id["tpl_default_weekday"]
    # Extend blk_morning_read (465..500) to 520 so it overlaps blk_slot_1 (510..560)
    for b in blocks:
        if b.id == "blk_morning_read":
            b.end_min = 520
    # Add an outer wrapper overlapping multiple subsequent slots via active max end_min
    blocks.append(
        TimeBlockDTO(
            id="blk_outer_overlap",
            template_id="tpl_default_weekday",
            section_group="custom",
            block_type="routine",
            slot_index=None,
            title="大块冲突",
            start_min=835,
            end_min=960,
            sort_order=99,
        )
    )

    violations = verify_schedule_state(state)
    overlaps = [v for v in violations if v.code == "OVERLAP"]
    assert len(overlaps) >= 2
    assert any(
        set(v.block_ids) == {"blk_morning_read", "blk_slot_1"} and v.day_of_week == 1
        for v in overlaps
    )
    assert any("blk_outer_overlap" in v.block_ids and "blk_slot_5" in v.block_ids for v in overlaps)


def test_verify_invalid_slot_index_on_blocks_and_assignments():
    state = create_default_schedule_state()
    blocks = state.blocks_by_template_id["tpl_default_weekday"]
    # Make slot 8 duplicate slot 2 and add a class_slot with slot_index=None
    for b in blocks:
        if b.id == "blk_slot_8":
            b.slot_index = 2
    blocks.append(
        TimeBlockDTO.model_construct(
            id="blk_slot_missing_idx",
            template_id="tpl_default_weekday",
            section_group="evening_study",
            block_type="class_slot",
            slot_index=None,
            title="无编号课时",
            start_min=1230,
            end_min=1280,
            sort_order=15,
            start_bell_sound="class_start",
            end_bell_sound="class_end",
        )
    )
    # Assignment targeting non-existent slot 99 on Wednesday
    state.assignments.append(
        WeeklyAssignmentDTO(
            id="asg_ghost",
            day_of_week=3,
            slot_index=99,
            subject="高等数学",
        )
    )

    # Duplicate assignment on the same (day_of_week, slot_index) must be rejected
    state.assignments.append(
        WeeklyAssignmentDTO(
            id="asg_valid_1",
            day_of_week=1,
            slot_index=1,
            subject="英语",
        )
    )
    state.assignments.append(
        WeeklyAssignmentDTO(
            id="asg_dup_1",
            day_of_week=1,
            slot_index=1,
            subject="物理",
        )
    )

    violations = verify_schedule_state(state)
    slot_violations = [v for v in violations if v.code == "INVALID_SLOT_INDEX"]
    assert any("blk_slot_missing_idx" in v.block_ids for v in slot_violations)
    assert any(set(v.block_ids) == {"blk_slot_2", "blk_slot_8"} for v in slot_violations)
    assert any(v.day_of_week == 3 and "99" in v.message for v in slot_violations)
    assert any(v.code == "OVERLAP" and v.day_of_week == 1 and "asg_dup_1" in v.message for v in violations)


def test_verify_missing_protected_routine_and_lesson_count_mismatch():
    state = create_default_schedule_state()
    # Give Wednesday a custom 6-slot template missing lunch
    wed_blocks = [
        b.model_copy(
            update={
                "id": f"tpl_wed:{b.id}",
                "template_id": "tpl_wed",
            }
        )
        for b in state.blocks_by_template_id["tpl_default_weekday"]
        if b.section_group != "lunch" and (b.slot_index is None or b.slot_index <= 6)
    ]
    state.templates.append(ScheduleTemplateDTO(id="tpl_wed", name="周三自定义"))
    state.blocks_by_template_id["tpl_wed"] = wed_blocks
    state.weekday_map[3] = "tpl_wed"

    # Without constraints, structurally valid
    assert verify_schedule_state(state) == []

    # With protected_groups & target_daily_lessons=8, only Wednesday violates
    violations = verify_schedule_state(
        state,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
        target_daily_lessons=8,
    )
    assert [v.code for v in violations] == [
        "MISSING_PROTECTED_ROUTINE",
        "LESSON_COUNT_MISMATCH",
    ]
    assert all(v.day_of_week == 3 for v in violations)
    assert "lunch" in violations[0].message

    # Tolerance=2 allows 6 lessons when target is 8
    tolerated = verify_schedule_state(
        state,
        protected_groups=None,
        target_daily_lessons=8,
        lesson_tolerance=2,
    )
    assert tolerated == []


def test_sandbox_deep_copies_initial_state_and_inspect_schedule():
    initial = create_default_schedule_state()
    initial.assignments.append(
        WeeklyAssignmentDTO(
            id="asg_1",
            day_of_week=1,
            slot_index=1,
            subject="英语词汇",
            source_ref="Unit 1",
        )
    )
    frozen_snapshot = initial.model_copy(deep=True)

    sandbox = ScheduleSandbox(initial)
    full_inspect = sandbox.inspect_schedule()
    assert len(full_inspect["days"]) == 7
    assert full_inspect["total_assignments"] == 1
    inspected = sandbox.inspect_schedule(day_of_week=3)
    # Must be cleanly JSON-serializable for LLM tool return
    encoded = json.dumps(inspected, ensure_ascii=False)
    assert "blk_morning_read" in encoded
    assert inspected["days"][0]["day_of_week"] == 3
    assert inspected["days"][0]["shared_with_days"] == [1, 2, 3, 4, 5, 6, 7]

    sandbox.update_time_block(
        day_of_week=3,
        block_id="blk_morning_read",
        start_min=465,
        end_min=490,
        scope="day_only",
        bell_enabled=False,
    )
    sandbox.assign_course(
        day_of_week=3,
        slot_index=1,
        subject="数据结构",
        syllabus_item_id="syl_1",
    )
    sandbox.swap_courses(1, 1, 2, 1)
    sandbox.clear_slot(2, 1)

    assert initial == frozen_snapshot


def test_sandbox_update_time_block_day_only_clones_wednesday_only():
    initial = create_default_schedule_state()
    sandbox = ScheduleSandbox(initial)

    res1 = sandbox.update_time_block(
        day_of_week=3,
        block_id="blk_morning_read",
        start_min=465,
        end_min=490,
        scope="day_only",
        bell_enabled=False,
    )
    assert res1["cloned"] is True
    wed_tpl_id = res1["template_id"]
    assert wed_tpl_id.startswith("tpl_day3_")

    state_after_first = sandbox.get_state()
    assert len(state_after_first.templates) == 2
    wed_tpl = next(t for t in state_after_first.templates if t.id == wed_tpl_id)
    assert wed_tpl.name == "周三自定义"
    assert wed_tpl.is_default is False

    # Other weekdays stay on default template with original 465..500 and bells intact
    for day in [1, 2, 4, 5, 6, 7]:
        assert state_after_first.weekday_map[day] == "tpl_default_weekday"
    default_mr = next(
        b
        for b in state_after_first.blocks_by_template_id["tpl_default_weekday"]
        if b.id == "blk_morning_read"
    )
    assert default_mr.start_min == 465
    assert default_mr.end_min == 500
    assert default_mr.start_bell_sound == "class_start"
    assert default_mr.end_bell_sound == "class_end"

    # Subsequent edit on day 3 using original block_id still resolves cloned block and does NOT re-clone
    res2 = sandbox.update_time_block(
        day_of_week=3,
        block_id="blk_morning_read",
        start_min=465,
        end_min=495,
        scope="day_only",
        bell_enabled=True,
    )
    assert res2["cloned"] is False
    assert res2["template_id"] == wed_tpl_id
    assert res2["block"]["id"] == f"{wed_tpl_id}:blk_morning_read"
    assert res2["block"]["end_min"] == 495
    assert res2["block"]["start_bell_sound"] == "class_start"
    assert res2["block"]["end_bell_sound"] == "class_end"

    proposal = sandbox.build_proposal(summary="周三早读缩至30分钟", reasoning="周三需补觉")
    assert [op.op for op in proposal.diff_ops] == [
        "clone_template",
        "update_block",
        "update_block",
    ]
    assert verify_schedule_state(proposal.proposed_state) == []

    # Re-cloning an already-prefixed template bound to two days must NOT stack prefixes
    shared_cloned = sandbox.get_state()
    shared_cloned.weekday_map[4] = wed_tpl_id
    sandbox2 = ScheduleSandbox(shared_cloned)
    res_day4 = sandbox2.update_time_block(
        day_of_week=4,
        block_id=f"{wed_tpl_id}:blk_morning_read",
        start_min=470,
        end_min=495,
        scope="day_only",
    )
    day4_tpl_id = res_day4["template_id"]
    assert res_day4["block"]["id"] == f"{day4_tpl_id}:blk_morning_read"
    assert res_day4["block"]["id"].count(":") == 1


def test_sandbox_update_time_block_template_scope_updates_all_days():
    sandbox = ScheduleSandbox(create_default_schedule_state())
    res = sandbox.update_time_block(
        day_of_week=3,
        block_id="blk_breakfast",
        start_min=435,
        end_min=460,
        scope="template",
        bell_enabled=True,
    )
    assert res["cloned"] is False
    assert res["template_id"] == "tpl_default_weekday"
    state = sandbox.get_state()
    assert len(state.templates) == 1
    breakfast = next(
        b for b in state.blocks_by_template_id["tpl_default_weekday"] if b.id == "blk_breakfast"
    )
    assert breakfast.end_min == 460
    assert breakfast.start_bell_sound is not None


def test_sandbox_batch_update_class_duration_cascade_and_overlap_guard():
    sandbox = ScheduleSandbox(create_default_schedule_state())
    res = sandbox.batch_update_class_duration(
        day_of_week=3,
        duration_min=45,
        break_min=10,
        scope="day_only",
    )
    assert res["cloned"] is True
    wed_tpl_id = res["template_id"]
    state = sandbox.get_state()
    wed_tpl = next(t for t in state.templates if t.id == wed_tpl_id)
    assert wed_tpl.default_class_min == 45
    assert wed_tpl.default_break_min == 10

    slots = {
        b.slot_index: (b.start_min, b.end_min)
        for b in state.blocks_by_template_id[wed_tpl_id]
        if b.block_type == "class_slot"
    }
    assert slots == {
        1: (510, 555),
        2: (565, 610),
        3: (620, 665),
        4: (840, 885),
        5: (895, 940),
        6: (950, 995),
        7: (1110, 1155),
        8: (1165, 1210),
    }

    # Now push duration to 70m -> slot 3 ends at 740, overlapping lunch (690..750)
    sandbox.batch_update_class_duration(
        day_of_week=3,
        duration_min=70,
        break_min=10,
        scope="day_only",
    )
    with pytest.raises(ScheduleValidationError) as exc_info:
        sandbox.build_proposal(summary="极端延长课时", reasoning="测试冲突拦截")
    assert any(v.code == "OVERLAP" for v in exc_info.value.violations)


def test_sandbox_assign_swap_clear_courses_and_build_proposal():
    sandbox = ScheduleSandbox(create_default_schedule_state())
    sandbox.assign_course(
        day_of_week=1,
        slot_index=1,
        subject="高等数学",
        task_detail="极限精练",
        source_ref="第1章 p.1-15",
        syllabus_item_id="syl_math_1",
        color_hex="#2563EB",
    )
    sandbox.assign_course(
        day_of_week=1,
        slot_index=1,
        subject="高等数学（更新）",
        task_detail="洛必达法则",
        source_ref="第2章 p.20",
        syllabus_item_id="syl_math_2",
    )
    sandbox.assign_course(
        day_of_week=2,
        slot_index=3,
        subject="英语阅读",
        syllabus_item_id="syl_eng_1",
    )
    # Swap two occupied slots
    sandbox.swap_courses(1, 1, 2, 3)
    # Swap occupied (2, 3) into empty (3, 4)
    sandbox.swap_courses(2, 3, 3, 4)
    # Swap two empty slots safely
    sandbox.swap_courses(4, 1, 4, 2)
    # Clear an empty valid slot safely and clear an occupied slot
    sandbox.clear_slot(5, 1)
    sandbox.clear_slot(1, 1)

    with pytest.raises(ValueError):
        sandbox.assign_course(day_of_week=1, slot_index=99, subject="非法槽位")
    with pytest.raises(ValueError):
        sandbox.clear_slot(day_of_week=1, slot_index=99)
    # bool is a subclass of int in Python (True == 1); clear_slot must reject booleans even if slot 1 is occupied
    sandbox.assign_course(day_of_week=1, slot_index=1, subject="高等数学")
    with pytest.raises(ValueError, match="integer"):
        sandbox.clear_slot(1, True)  # type: ignore[arg-type]
    sandbox.clear_slot(1, 1)

    assert len(sandbox.diff_ops) == 10

    proposal = sandbox.build_proposal(
        summary="安排高数与英语任务",
        reasoning="匹配任务池并调换位置",
        repair_attempts=1,
        protected_groups=DEFAULT_PROTECTED_GROUPS,
        target_daily_lessons=8,
    )
    assert isinstance(proposal, SchedulePlanProposal)
    assert proposal.repair_attempts == 1
    assert set(proposal.referenced_syllabus_item_ids) == {"syl_math_1", "syl_math_2", "syl_eng_1"}
    assert [op.op for op in proposal.diff_ops] == [
        "assign_course",
        "assign_course",
        "assign_course",
        "swap_courses",
        "swap_courses",
        "swap_courses",
        "clear_slot",
        "clear_slot",
        "assign_course",
        "clear_slot",
    ]
    assert len(proposal.proposed_state.assignments) == 1
    moved = proposal.proposed_state.assignments[0]
    assert moved.day_of_week == 3
    assert moved.slot_index == 4
    assert moved.subject == "高等数学（更新）"
    assert verify_schedule_state(proposal.proposed_state) == []

    restored = SchedulePlanProposal.model_validate_json(proposal.model_dump_json())
    assert restored.proposal_id == proposal.proposal_id
    assert len(restored.diff_ops) == len(proposal.diff_ops)

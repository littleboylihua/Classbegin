import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import { TimeBlock, WeeklyAssignment } from '../../src/domain/types';
import { buildRollingBellQueue } from '../../src/domain/bellQueue';

describe('buildRollingBellQueue', () => {
  it('wraps smoothly from Sunday 23:55 across Monday and Tuesday within 48h without duplicating 07:00 bell', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    // Review Focus #1: Sunday 2026-12-13 23:55 local time
    const sundayLate = new Date(2026, 11, 13, 23, 55, 0, 0);
    const events = buildRollingBellQueue({
      now: sundayLate,
      horizonHours: 48,
      getDayPlan: (dow) => ({
        blocks,
        assignments:
          dow === 1
            ? [
                {
                  id: 'a1',
                  dayOfWeek: 1,
                  slotIndex: 1,
                  subject: '线性代数',
                  taskDetail: null,
                  sourceRef: null,
                  syllabusItemId: null,
                  colorHex: '#2563EB',
                },
              ]
            : [],
      }),
    });

    const ids = events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(events[0].triggerAtMs).toBe(new Date(2026, 11, 14, 7, 0, 0, 0).getTime());
    expect(events[0].sound).toBe('prep_bell');
    const monSlot1Start = events.find(
      (e) => e.triggerAtMs === new Date(2026, 11, 14, 8, 30, 0, 0).getTime() && e.edge === 'start',
    );
    expect(monSlot1Start?.title).toContain('线性代数');
    expect(events.every((e) => e.triggerAtMs > sundayLate.getTime())).toBe(true);
    expect(events.every((e) => e.triggerAtMs <= sundayLate.getTime() + 48 * 3600 * 1000)).toBe(true);
  });

  it('omits mutedDateStr events while preserving next day bells', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    const monMorning = new Date(2026, 11, 14, 6, 0, 0, 0);
    const events = buildRollingBellQueue({
      now: monMorning,
      horizonHours: 48,
      mutedDateStr: '2026-12-14',
      getDayPlan: () => ({ blocks, assignments: [] }),
    });
    expect(events.some((e) => e.dateStr === '2026-12-14')).toBe(false);
    expect(events.some((e) => e.dateStr === '2026-12-15')).toBe(true);
  });

  it('defaults horizonHours to 48 and enforces (now, now + horizon] bounds', () => {
    const block: TimeBlock = {
      id: 'blk_boundary',
      templateId: 'tpl_1',
      sectionGroup: 'morning_read',
      blockType: 'routine',
      slotIndex: null,
      title: '自习',
      startMin: 540, // 09:00
      endMin: 600, // 10:00
      sortOrder: 1,
      startBellSound: 'class_start',
      endBellSound: 'class_end',
    };

    // Exactly 2026-12-14 09:00:00 -> start at 09:00 on Dec 14 is excluded (> now),
    // start at 09:00 on Dec 16 is exactly +48h so it is included (<= now + 48h).
    const monNine = new Date(2026, 11, 14, 9, 0, 0, 0);
    const events = buildRollingBellQueue({
      now: monNine,
      getDayPlan: () => ({ blocks: [block], assignments: [] }),
    });

    expect(events.map((e) => e.id)).toEqual([
      '2026-12-14:blk_boundary:end',
      '2026-12-15:blk_boundary:start',
      '2026-12-15:blk_boundary:end',
      '2026-12-16:blk_boundary:start',
    ]);
  });

  it('handles endMin === 1440 safely and sorts equal triggerAtMs deterministically by id', () => {
    const lateBlock: TimeBlock = {
      id: 'blk_late',
      templateId: 'tpl_1',
      sectionGroup: 'custom',
      blockType: 'routine',
      slotIndex: null,
      title: '晚间复盘',
      startMin: 1380, // 23:00
      endMin: 1440, // 24:00 (next day 00:00)
      sortOrder: 1,
      startBellSound: 'prep_bell',
      endBellSound: 'gentle_chime',
    };
    const midnightBlock: TimeBlock = {
      id: 'blk_midnight',
      templateId: 'tpl_1',
      sectionGroup: 'custom',
      blockType: 'routine',
      slotIndex: null,
      title: '零点切换',
      startMin: 0, // 00:00
      endMin: 30,
      sortOrder: 0,
      startBellSound: 'gentle_chime',
      endBellSound: null,
    };

    const now = new Date(2026, 11, 14, 22, 0, 0, 0);
    const events = buildRollingBellQueue({
      now,
      horizonHours: 4,
      getDayPlan: (dow) => ({
        blocks: dow === 1 ? [lateBlock] : [midnightBlock],
        assignments: [],
      }),
    });

    expect(events).toHaveLength(3);
    expect(events[0].id).toBe('2026-12-14:blk_late:start');
    // Both occur at 2026-12-15 00:00:00; sorted deterministically by id
    expect(events[1].triggerAtMs).toBe(new Date(2026, 11, 15, 0, 0, 0, 0).getTime());
    expect(events[2].triggerAtMs).toBe(new Date(2026, 11, 15, 0, 0, 0, 0).getTime());
    expect(events[1].id).toBe('2026-12-14:blk_late:end');
    expect(events[1].dateStr).toBe('2026-12-14');
    expect(events[2].id).toBe('2026-12-15:blk_midnight:start');
    expect(events[2].dateStr).toBe('2026-12-15');
  });

  it('formats assigned class_slot and unassigned/routine bell titles and bodies in Chinese and maps ISO weekdays', () => {
    const blocks: TimeBlock[] = [
      {
        id: 'blk_slot_1',
        templateId: 'tpl_1',
        sectionGroup: 'morning_class',
        blockType: 'class_slot',
        slotIndex: 1,
        title: '第1节',
        startMin: 510,
        endMin: 560,
        sortOrder: 1,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        id: 'blk_slot_2',
        templateId: 'tpl_1',
        sectionGroup: 'morning_class',
        blockType: 'class_slot',
        slotIndex: 2,
        title: '第2节',
        startMin: 570,
        endMin: 620,
        sortOrder: 2,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        id: 'blk_read',
        templateId: 'tpl_1',
        sectionGroup: 'morning_read',
        blockType: 'routine',
        slotIndex: null,
        title: '早读',
        startMin: 480,
        endMin: 500,
        sortOrder: 0,
        startBellSound: 'prep_bell',
        endBellSound: null,
      },
    ];
    const assignments: WeeklyAssignment[] = [
      {
        id: 'asg_1',
        dayOfWeek: 7,
        slotIndex: 1,
        subject: '高等数学',
        taskDetail: '第3章习题',
        syllabusItemId: null,
        sourceRef: null,
        colorHex: '#2563EB',
      },
    ];

    const requestedWeekdays: number[] = [];
    // Sunday 2026-12-13 06:00 -> covers Sun (7) and Mon (1) within 24h
    const events = buildRollingBellQueue({
      now: new Date(2026, 11, 13, 6, 0, 0, 0),
      horizonHours: 24,
      getDayPlan: (dow) => {
        requestedWeekdays.push(dow);
        return {
          blocks,
          assignments: dow === 7 ? assignments : [],
        };
      },
    });

    expect(requestedWeekdays).toEqual([7, 1]);

    const readStart = events.find((e) => e.id === '2026-12-13:blk_read:start');
    expect(readStart).toMatchObject({
      title: '早读开始',
      sound: 'prep_bell',
    });
    expect(readStart?.body.length).toBeGreaterThan(0);

    // blk_read has endBellSound: null -> no end event
    expect(events.some((e) => e.id === '2026-12-13:blk_read:end')).toBe(false);

    const slot1Start = events.find((e) => e.id === '2026-12-13:blk_slot_1:start');
    const slot1End = events.find((e) => e.id === '2026-12-13:blk_slot_1:end');
    expect(slot1Start).toMatchObject({
      title: '第1节上课：高等数学',
      body: '第3章习题',
    });
    expect(slot1End).toMatchObject({
      title: '第1节下课：高等数学',
    });
    expect(slot1End?.body.length).toBeGreaterThan(0);

    const slot2Start = events.find((e) => e.id === '2026-12-13:blk_slot_2:start');
    const slot2End = events.find((e) => e.id === '2026-12-13:blk_slot_2:end');
    expect(slot2Start?.title).toBe('第2节开始');
    expect(slot2End?.title).toBe('第2节结束');
  });

  it('returns an empty queue when horizonHours is zero or negative', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    const now = new Date(2026, 11, 14, 6, 0, 0, 0);
    expect(
      buildRollingBellQueue({
        now,
        horizonHours: 0,
        getDayPlan: () => ({ blocks, assignments: [] }),
      }),
    ).toEqual([]);
    expect(
      buildRollingBellQueue({
        now,
        horizonHours: -5,
        getDayPlan: () => ({ blocks, assignments: [] }),
      }),
    ).toEqual([]);
  });
});

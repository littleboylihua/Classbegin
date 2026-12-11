import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import {
  recalculateClassDurations,
  resolveCurrentTimelineState,
  validateTimeBlocks,
} from '../../src/domain/scheduleEngine';
import { TimeBlock, WeeklyAssignment } from '../../src/domain/types';

describe('scheduleEngine', () => {
  describe('validateTimeBlocks', () => {
    it('detects out-of-range, inverted, and overlapping blocks', () => {
      const { blocks } = createDefaultScheduleBundle(0);
      expect(validateTimeBlocks(blocks)).toEqual([]);

      const bad = [
        { ...blocks[0], startMin: 500, endMin: 480 },
        { ...blocks[1], startMin: 470, endMin: 510 },
      ];
      const violations = validateTimeBlocks(bad);
      expect(violations.map((v) => v.code)).toContain('INVALID_RANGE');
      expect(violations.map((v) => v.code)).toContain('OVERLAP');
    });

    it('flags negative startMin, endMin > 1440, equal start/end, and does not mutate input', () => {
      const { blocks } = createDefaultScheduleBundle(0);
      const snapshot = blocks.map((b) => ({ ...b }));

      const outOfBounds: TimeBlock[] = [
        { ...blocks[0], id: 'neg', startMin: -5, endMin: 10 },
        { ...blocks[1], id: 'over', startMin: 1400, endMin: 1450 },
        { ...blocks[2], id: 'zero_len', startMin: 100, endMin: 100 },
      ];
      const violations = validateTimeBlocks(outOfBounds);
      expect(violations.filter((v) => v.code === 'INVALID_RANGE')).toHaveLength(3);

      expect(validateTimeBlocks(blocks)).toEqual([]);
      expect(blocks).toEqual(snapshot);
    });

    it('flags null, non-positive, non-integer, and duplicate slotIndex on class_slot blocks', () => {
      const { blocks } = createDefaultScheduleBundle(0);
      const slot1 = blocks.find((b) => b.slotIndex === 1)!;
      const slot2 = blocks.find((b) => b.slotIndex === 2)!;
      const slot3 = blocks.find((b) => b.slotIndex === 3)!;
      const slot4 = blocks.find((b) => b.slotIndex === 4)!;

      const invalidSlots: TimeBlock[] = [
        { ...slot1, id: 's_null', slotIndex: null },
        { ...slot2, id: 's_zero', slotIndex: 0 },
        { ...slot3, id: 's_float', slotIndex: 1.5 },
        { ...slot4, id: 's_dup_a', slotIndex: 2 },
        { ...slot4, id: 's_dup_b', slotIndex: 2, startMin: 1020, endMin: 1070 },
      ];

      const violations = validateTimeBlocks(invalidSlots);
      const slotViolations = violations.filter((v) => v.code === 'INVALID_SLOT_INDEX');
      expect(slotViolations.length).toBeGreaterThanOrEqual(4);
      const flaggedIds = new Set(slotViolations.flatMap((v) => v.blockIds));
      expect(flaggedIds).toEqual(new Set(['s_null', 's_zero', 's_float', 's_dup_a', 's_dup_b']));
    });
  });

  describe('recalculateClassDurations', () => {
    it('recalculates class durations and flags collision with lunch when pushed past 11:30', () => {
      const { blocks } = createDefaultScheduleBundle(0);
      const originalSnapshot = blocks.map((b) => ({ ...b }));

      const ok = recalculateClassDurations(blocks, 45, 10);
      expect(ok.violations).toEqual([]);
      const morning = ok.blocks.filter((b) => b.sectionGroup === 'morning_class');
      expect(morning.map((b) => [b.startMin, b.endMin])).toEqual([
        [510, 555],
        [565, 610],
        [620, 665],
      ]);

      const afternoon = ok.blocks.filter((b) => b.sectionGroup === 'afternoon_class');
      expect(afternoon.map((b) => [b.startMin, b.endMin])).toEqual([
        [840, 885],
        [895, 940],
        [950, 995],
      ]);

      const evening = ok.blocks.filter((b) => b.sectionGroup === 'evening_study');
      expect(evening.map((b) => [b.startMin, b.endMin])).toEqual([
        [1110, 1155],
        [1165, 1210],
      ]);

      // Input blocks must not be mutated
      expect(blocks).toEqual(originalSnapshot);

      // Review Focus #2: 70m classes push slot 3 past 11:30 (690) lunch
      const collided = recalculateClassDurations(blocks, 70, 10);
      expect(collided.violations.some((v) => v.code === 'OVERLAP')).toBe(true);
    });

    it('guards against non-positive classMin or negative breakMin with INVALID_RANGE', () => {
      const { blocks } = createDefaultScheduleBundle(0);
      const badClass = recalculateClassDurations(blocks, 0, 10);
      expect(badClass.violations.some((v) => v.code === 'INVALID_RANGE')).toBe(true);
      expect(badClass.blocks).toEqual(blocks);

      const badBreak = recalculateClassDurations(blocks, 45, -1);
      expect(badBreak.violations.some((v) => v.code === 'INVALID_RANGE')).toBe(true);
      expect(badBreak.blocks).toEqual(blocks);
    });
  });

  describe('resolveCurrentTimelineState', () => {
    const assignments: WeeklyAssignment[] = [
      {
        id: 'a1',
        dayOfWeek: 1,
        slotIndex: 1,
        subject: '高等数学',
        taskDetail: '极限',
        sourceRef: null,
        syllabusItemId: null,
        colorHex: '#2563EB',
      },
      {
        id: 'a2',
        dayOfWeek: 1,
        slotIndex: 2,
        subject: '英语阅读',
        taskDetail: '真题1篇',
        sourceRef: null,
        syllabusItemId: null,
        colorHex: '#16A34A',
      },
    ];

    it('resolves in_block, break, and next assignment accurately', () => {
      const { blocks } = createDefaultScheduleBundle(0);

      const inClass = resolveCurrentTimelineState(blocks, assignments, 520); // 08:40
      expect(inClass.status).toBe('in_block');
      expect(inClass.currentBlock?.id).toBe('blk_slot_1');
      expect(inClass.currentAssignment?.subject).toBe('高等数学');
      expect(inClass.nextBlock?.id).toBe('blk_slot_2');
      expect(inClass.nextAssignment?.subject).toBe('英语阅读');
      expect(inClass.remainingMin).toBe(40);

      const inBreak = resolveCurrentTimelineState(blocks, assignments, 565); // 09:25
      expect(inBreak.status).toBe('break');
      expect(inBreak.currentBlock).toBeNull();
      expect(inBreak.currentAssignment).toBeNull();
      expect(inBreak.nextBlock?.id).toBe('blk_slot_2');
      expect(inBreak.nextAssignment?.subject).toBe('英语阅读');
      expect(inBreak.remainingMin).toBe(5);
    });

    it('resolves idle before first block, at/after last block, and handles empty schedule', () => {
      const { blocks } = createDefaultScheduleBundle(0);

      const beforeStart = resolveCurrentTimelineState(blocks, assignments, 400); // 06:40 before 07:00 wakeup
      expect(beforeStart.status).toBe('idle');
      expect(beforeStart.currentBlock).toBeNull();
      expect(beforeStart.currentAssignment).toBeNull();
      expect(beforeStart.nextBlock?.id).toBe('blk_wakeup');
      expect(beforeStart.nextAssignment).toBeNull();
      expect(beforeStart.remainingMin).toBe(20);

      const afterEnd = resolveCurrentTimelineState(blocks, assignments, 1220); // 20:20 exact end of slot 8
      expect(afterEnd.status).toBe('idle');
      expect(afterEnd.currentBlock).toBeNull();
      expect(afterEnd.currentAssignment).toBeNull();
      expect(afterEnd.nextBlock).toBeNull();
      expect(afterEnd.nextAssignment).toBeNull();
      expect(afterEnd.remainingMin).toBe(0);

      const empty = resolveCurrentTimelineState([], assignments, 600);
      expect(empty).toEqual({
        status: 'idle',
        currentBlock: null,
        currentAssignment: null,
        nextBlock: null,
        nextAssignment: null,
        remainingMin: 0,
      });
    });
  });
});

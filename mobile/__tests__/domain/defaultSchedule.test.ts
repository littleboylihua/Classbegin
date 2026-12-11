import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';

describe('createDefaultScheduleBundle', () => {
  it('builds the spec default 9-segment 8-lesson 50m/10m schedule', () => {
    const bundle = createDefaultScheduleBundle(1700000000000);
    expect(bundle.template.defaultClassMin).toBe(50);
    expect(bundle.template.defaultBreakMin).toBe(10);
    expect(bundle.template.isDefault).toBe(true);
    expect(bundle.template.updatedAt).toBe(1700000000000);

    const groups = new Set(bundle.blocks.map((b) => b.sectionGroup));
    expect(groups).toEqual(
      new Set([
        'wakeup',
        'breakfast',
        'morning_read',
        'morning_class',
        'lunch',
        'nap',
        'afternoon_class',
        'dinner',
        'evening_study',
      ]),
    );

    const classSlots = bundle.blocks.filter((b) => b.blockType === 'class_slot');
    expect(classSlots).toHaveLength(8);
    expect(classSlots.map((b) => b.slotIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const slot of classSlots) {
      expect(slot.endMin - slot.startMin).toBe(50);
      expect(slot.startBellSound).toBe('class_start');
      expect(slot.endBellSound).toBe('class_end');
    }

    expect(bundle.blocks[0]).toMatchObject({ sectionGroup: 'wakeup', startMin: 420, endMin: 435 });
    expect(Object.keys(bundle.weekdayMap)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });

  it('matches all spec section 5.1 segment times, bell sounds, and template bindings', () => {
    const bundle = createDefaultScheduleBundle(1700000000000);
    const { template, blocks, weekdayMap } = bundle;

    for (let day = 1; day <= 7; day += 1) {
      expect(weekdayMap[day]).toBe(template.id);
    }

    for (let i = 0; i < blocks.length; i += 1) {
      expect(blocks[i].templateId).toBe(template.id);
      expect(blocks[i].sortOrder).toBe(i + 1);
      expect(blocks[i].startMin).toBeLessThan(blocks[i].endMin);
      if (i > 0) {
        expect(blocks[i].startMin).toBeGreaterThanOrEqual(blocks[i - 1].endMin);
      }
    }

    const simplified = blocks.map((b) => ({
      sectionGroup: b.sectionGroup,
      blockType: b.blockType,
      slotIndex: b.slotIndex,
      startMin: b.startMin,
      endMin: b.endMin,
      startBellSound: b.startBellSound,
      endBellSound: b.endBellSound,
    }));

    expect(simplified).toEqual([
      {
        sectionGroup: 'wakeup',
        blockType: 'routine',
        slotIndex: null,
        startMin: 420,
        endMin: 435,
        startBellSound: 'prep_bell',
        endBellSound: null,
      },
      {
        sectionGroup: 'breakfast',
        blockType: 'routine',
        slotIndex: null,
        startMin: 435,
        endMin: 465,
        startBellSound: null,
        endBellSound: null,
      },
      {
        sectionGroup: 'morning_read',
        blockType: 'routine',
        slotIndex: null,
        startMin: 465,
        endMin: 500,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'morning_class',
        blockType: 'class_slot',
        slotIndex: 1,
        startMin: 510,
        endMin: 560,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'morning_class',
        blockType: 'class_slot',
        slotIndex: 2,
        startMin: 570,
        endMin: 620,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'morning_class',
        blockType: 'class_slot',
        slotIndex: 3,
        startMin: 630,
        endMin: 680,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'lunch',
        blockType: 'routine',
        slotIndex: null,
        startMin: 690,
        endMin: 750,
        startBellSound: null,
        endBellSound: null,
      },
      {
        sectionGroup: 'nap',
        blockType: 'routine',
        slotIndex: null,
        startMin: 750,
        endMin: 830,
        startBellSound: null,
        endBellSound: 'prep_bell',
      },
      {
        sectionGroup: 'afternoon_class',
        blockType: 'class_slot',
        slotIndex: 4,
        startMin: 840,
        endMin: 890,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'afternoon_class',
        blockType: 'class_slot',
        slotIndex: 5,
        startMin: 900,
        endMin: 950,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'afternoon_class',
        blockType: 'class_slot',
        slotIndex: 6,
        startMin: 960,
        endMin: 1010,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'dinner',
        blockType: 'routine',
        slotIndex: null,
        startMin: 1020,
        endMin: 1110,
        startBellSound: null,
        endBellSound: null,
      },
      {
        sectionGroup: 'evening_study',
        blockType: 'class_slot',
        slotIndex: 7,
        startMin: 1110,
        endMin: 1160,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
      {
        sectionGroup: 'evening_study',
        blockType: 'class_slot',
        slotIndex: 8,
        startMin: 1170,
        endMin: 1220,
        startBellSound: 'class_start',
        endBellSound: 'class_end',
      },
    ]);
  });
});

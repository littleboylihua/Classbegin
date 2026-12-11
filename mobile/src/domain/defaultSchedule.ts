import { ScheduleTemplate, TimeBlock } from './types';

export interface DefaultScheduleBundle {
  template: ScheduleTemplate;
  blocks: TimeBlock[];
  weekdayMap: Record<number, string>;
}

const DEFAULT_TEMPLATE_ID = 'tpl_default_weekday';

type SeedBlockSpec = Omit<TimeBlock, 'templateId' | 'sortOrder'>;

const DEFAULT_BLOCK_SPECS: readonly SeedBlockSpec[] = [
  {
    id: 'blk_wakeup',
    sectionGroup: 'wakeup',
    blockType: 'routine',
    slotIndex: null,
    title: '起床',
    startMin: 420,
    endMin: 435,
    startBellSound: 'prep_bell',
    endBellSound: null,
  },
  {
    id: 'blk_breakfast',
    sectionGroup: 'breakfast',
    blockType: 'routine',
    slotIndex: null,
    title: '早餐时间',
    startMin: 435,
    endMin: 465,
    startBellSound: null,
    endBellSound: null,
  },
  {
    id: 'blk_morning_read',
    sectionGroup: 'morning_read',
    blockType: 'routine',
    slotIndex: null,
    title: '早读时间',
    startMin: 465,
    endMin: 500,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_1',
    sectionGroup: 'morning_class',
    blockType: 'class_slot',
    slotIndex: 1,
    title: '第1节',
    startMin: 510,
    endMin: 560,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_2',
    sectionGroup: 'morning_class',
    blockType: 'class_slot',
    slotIndex: 2,
    title: '第2节',
    startMin: 570,
    endMin: 620,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_3',
    sectionGroup: 'morning_class',
    blockType: 'class_slot',
    slotIndex: 3,
    title: '第3节',
    startMin: 630,
    endMin: 680,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_lunch',
    sectionGroup: 'lunch',
    blockType: 'routine',
    slotIndex: null,
    title: '午餐时间',
    startMin: 690,
    endMin: 750,
    startBellSound: null,
    endBellSound: null,
  },
  {
    id: 'blk_nap',
    sectionGroup: 'nap',
    blockType: 'routine',
    slotIndex: null,
    title: '午休',
    startMin: 750,
    endMin: 830,
    startBellSound: null,
    endBellSound: 'prep_bell',
  },
  {
    id: 'blk_slot_4',
    sectionGroup: 'afternoon_class',
    blockType: 'class_slot',
    slotIndex: 4,
    title: '第4节',
    startMin: 840,
    endMin: 890,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_5',
    sectionGroup: 'afternoon_class',
    blockType: 'class_slot',
    slotIndex: 5,
    title: '第5节',
    startMin: 900,
    endMin: 950,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_6',
    sectionGroup: 'afternoon_class',
    blockType: 'class_slot',
    slotIndex: 6,
    title: '第6节',
    startMin: 960,
    endMin: 1010,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_dinner',
    sectionGroup: 'dinner',
    blockType: 'routine',
    slotIndex: null,
    title: '晚餐',
    startMin: 1020,
    endMin: 1110,
    startBellSound: null,
    endBellSound: null,
  },
  {
    id: 'blk_slot_7',
    sectionGroup: 'evening_study',
    blockType: 'class_slot',
    slotIndex: 7,
    title: '第7节',
    startMin: 1110,
    endMin: 1160,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
  {
    id: 'blk_slot_8',
    sectionGroup: 'evening_study',
    blockType: 'class_slot',
    slotIndex: 8,
    title: '第8节',
    startMin: 1170,
    endMin: 1220,
    startBellSound: 'class_start',
    endBellSound: 'class_end',
  },
];

/**
 * Builds the default 9-segment, 8-lesson (50m class / 10m break) schedule bundle
 * and binds Monday–Sunday (1..7) to that default template.
 */
export function createDefaultScheduleBundle(nowMs: number): DefaultScheduleBundle {
  const template: ScheduleTemplate = {
    id: DEFAULT_TEMPLATE_ID,
    name: '默认工作日作息',
    defaultClassMin: 50,
    defaultBreakMin: 10,
    isDefault: true,
    updatedAt: nowMs,
  };

  const blocks: TimeBlock[] = DEFAULT_BLOCK_SPECS.map((spec, index) => ({
    ...spec,
    templateId: template.id,
    sortOrder: index + 1,
  }));

  const weekdayMap: Record<number, string> = {};
  for (let day = 1; day <= 7; day += 1) {
    weekdayMap[day] = template.id;
  }

  return { template, blocks, weekdayMap };
}

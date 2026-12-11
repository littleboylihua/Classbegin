import { BellEvent, BellSoundId, TimeBlock, WeeklyAssignment } from './types';

export interface DayPlan {
  blocks: TimeBlock[];
  assignments: WeeklyAssignment[];
}

export interface BuildRollingBellQueueParams {
  now: Date;
  horizonHours?: number;
  getDayPlan: (dayOfWeek: number) => DayPlan;
  mutedDateStr?: string | null;
}

const DEFAULT_HORIZON_HOURS = 48;
const MS_PER_HOUR = 3600 * 1000;

function formatLocalDateStr(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function toIsoWeekday(date: Date): number {
  const jsDay = date.getDay();
  return jsDay === 0 ? 7 : jsDay;
}

function buildLocalTriggerMs(
  year: number,
  month: number,
  day: number,
  minuteOfDay: number,
): number {
  return new Date(
    year,
    month,
    day,
    Math.floor(minuteOfDay / 60),
    minuteOfDay % 60,
    0,
    0,
  ).getTime();
}

function formatBellCopy(
  block: TimeBlock,
  edge: 'start' | 'end',
  assignment: WeeklyAssignment | null,
): { title: string; body: string } {
  if (assignment) {
    if (edge === 'start') {
      const detail = assignment.taskDetail?.trim();
      return {
        title: `${block.title}上课：${assignment.subject}`,
        body: detail && detail.length > 0 ? detail : `请准备开始${assignment.subject}`,
      };
    }
    return {
      title: `${block.title}下课：${assignment.subject}`,
      body: `${assignment.subject}课程已结束，注意休息`,
    };
  }

  if (edge === 'start') {
    return {
      title: `${block.title}开始`,
      body: `现在进入${block.title}`,
    };
  }

  return {
    title: `${block.title}结束`,
    body: `${block.title}已结束`,
  };
}

/**
 * Generates a sorted rolling queue of offline bell events strictly within
 * `(now, now + horizonHours]` across local calendar days.
 */
export function buildRollingBellQueue(params: BuildRollingBellQueueParams): BellEvent[] {
  const { now, horizonHours = DEFAULT_HORIZON_HOURS, getDayPlan, mutedDateStr } = params;
  const nowMs = now.getTime();

  if (!Number.isFinite(nowMs) || !Number.isFinite(horizonHours) || horizonHours <= 0) {
    return [];
  }

  const horizonEndMs = nowMs + horizonHours * MS_PER_HOUR;
  const totalDays = Math.ceil(horizonHours / 24) + 1;
  const baseYear = now.getFullYear();
  const baseMonth = now.getMonth();
  const baseDay = now.getDate();

  const events: BellEvent[] = [];

  for (let dayOffset = 0; dayOffset < totalDays; dayOffset += 1) {
    const dayDate = new Date(baseYear, baseMonth, baseDay + dayOffset, 0, 0, 0, 0);
    const dateStr = formatLocalDateStr(dayDate);

    if (mutedDateStr && dateStr === mutedDateStr) {
      continue;
    }

    const year = dayDate.getFullYear();
    const month = dayDate.getMonth();
    const day = dayDate.getDate();
    const { blocks, assignments } = getDayPlan(toIsoWeekday(dayDate));

    const assignmentBySlot = new Map<number, WeeklyAssignment>();
    for (const assignment of assignments) {
      if (!assignmentBySlot.has(assignment.slotIndex)) {
        assignmentBySlot.set(assignment.slotIndex, assignment);
      }
    }

    for (const block of blocks) {
      const assignment =
        block.blockType === 'class_slot' && block.slotIndex !== null
          ? (assignmentBySlot.get(block.slotIndex) ?? null)
          : null;

      const edges: ReadonlyArray<{
        edge: 'start' | 'end';
        minuteOfDay: number;
        sound: BellSoundId | null;
      }> = [
        { edge: 'start', minuteOfDay: block.startMin, sound: block.startBellSound },
        { edge: 'end', minuteOfDay: block.endMin, sound: block.endBellSound },
      ];

      for (const { edge, minuteOfDay, sound } of edges) {
        if (sound === null) {
          continue;
        }

        const triggerAtMs = buildLocalTriggerMs(year, month, day, minuteOfDay);
        if (triggerAtMs <= nowMs || triggerAtMs > horizonEndMs) {
          continue;
        }

        const { title, body } = formatBellCopy(block, edge, assignment);
        events.push({
          id: `${dateStr}:${block.id}:${edge}`,
          dateStr,
          triggerAtMs,
          blockId: block.id,
          edge,
          sound,
          title,
          body,
        });
      }
    }
  }

  events.sort(
    (a, b) => a.triggerAtMs - b.triggerAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  return events;
}

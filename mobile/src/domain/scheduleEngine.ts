import { SectionGroup, TimeBlock, ValidationViolation, WeeklyAssignment } from './types';

export type TimelineStatus = 'in_block' | 'break' | 'idle';

export interface TimelineState {
  status: TimelineStatus;
  currentBlock: TimeBlock | null;
  currentAssignment: WeeklyAssignment | null;
  nextBlock: TimeBlock | null;
  nextAssignment: WeeklyAssignment | null;
  remainingMin: number;
}

export interface RecalculationResult {
  blocks: TimeBlock[];
  violations: ValidationViolation[];
}

const MINUTES_PER_DAY = 1440;
const CASCADE_GROUPS: readonly SectionGroup[] = [
  'morning_class',
  'afternoon_class',
  'evening_study',
];

function compareChronological(a: TimeBlock, b: TimeBlock): number {
  return a.startMin - b.startMin || a.endMin - b.endMin || a.sortOrder - b.sortOrder;
}

/**
 * Validates time bounds (0 <= startMin < endMin <= 1440), pairwise non-overlap,
 * and unique positive integer slotIndex values on class_slot blocks.
 */
export function validateTimeBlocks(blocks: TimeBlock[]): ValidationViolation[] {
  const violations: ValidationViolation[] = [];
  const slotIndexGroups = new Map<number, string[]>();

  for (const block of blocks) {
    const validRange =
      Number.isFinite(block.startMin) &&
      Number.isFinite(block.endMin) &&
      block.startMin >= 0 &&
      block.endMin <= MINUTES_PER_DAY &&
      block.startMin < block.endMin;

    if (!validRange) {
      violations.push({
        code: 'INVALID_RANGE',
        message: `Block "${block.title}" (${block.id}) has invalid time range ${block.startMin}-${block.endMin}.`,
        blockIds: [block.id],
      });
    }

    if (block.blockType === 'class_slot') {
      if (block.slotIndex === null || !Number.isInteger(block.slotIndex) || block.slotIndex <= 0) {
        violations.push({
          code: 'INVALID_SLOT_INDEX',
          message: `Class slot "${block.title}" (${block.id}) must have a positive integer slotIndex.`,
          blockIds: [block.id],
        });
      } else {
        const ids = slotIndexGroups.get(block.slotIndex) ?? [];
        ids.push(block.id);
        slotIndexGroups.set(block.slotIndex, ids);
      }
    }
  }

  for (const [slotIndex, ids] of slotIndexGroups.entries()) {
    if (ids.length > 1) {
      violations.push({
        code: 'INVALID_SLOT_INDEX',
        message: `Duplicate slotIndex ${slotIndex} across blocks: ${ids.join(', ')}.`,
        blockIds: ids,
      });
    }
  }

  const sorted = [...blocks].sort(compareChronological);
  if (sorted.length >= 2) {
    let activeEndBlock = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      const curr = sorted[i];
      if (activeEndBlock.endMin > curr.startMin) {
        violations.push({
          code: 'OVERLAP',
          message: `Block "${activeEndBlock.title}" (${activeEndBlock.id}) overlaps "${curr.title}" (${curr.id}).`,
          blockIds: [activeEndBlock.id, curr.id],
        });
      }
      if (curr.endMin > activeEndBlock.endMin) {
        activeEndBlock = curr;
      }
    }
  }

  return violations;
}

/**
 * Anchors each class section group at its first class_slot block's startMin
 * and cascades subsequent class_slot blocks by (classMin + breakMin).
 */
export function recalculateClassDurations(
  blocks: TimeBlock[],
  classMin: number,
  breakMin: number,
): RecalculationResult {
  const clonedBlocks = blocks.map((b) => ({ ...b }));

  if (
    !Number.isFinite(classMin) ||
    !Number.isFinite(breakMin) ||
    classMin <= 0 ||
    breakMin < 0
  ) {
    return {
      blocks: clonedBlocks,
      violations: [
        {
          code: 'INVALID_RANGE',
          message: `Class duration (${classMin}) must be > 0 and break duration (${breakMin}) must be >= 0.`,
          blockIds: [],
        },
      ],
    };
  }

  const stride = classMin + breakMin;
  for (const group of CASCADE_GROUPS) {
    const groupSlots = clonedBlocks
      .filter((b) => b.sectionGroup === group && b.blockType === 'class_slot')
      .sort((a, b) => a.sortOrder - b.sortOrder || a.startMin - b.startMin);

    if (groupSlots.length === 0) {
      continue;
    }

    const anchorStart = groupSlots[0].startMin;
    for (let i = 0; i < groupSlots.length; i += 1) {
      const startMin = anchorStart + i * stride;
      groupSlots[i].startMin = startMin;
      groupSlots[i].endMin = startMin + classMin;
    }
  }

  return {
    blocks: clonedBlocks,
    violations: validateTimeBlocks(clonedBlocks),
  };
}

/**
 * Resolves the current timeline status, active/upcoming blocks, matching assignments,
 * and remaining minutes for a given minute-of-day (0..1440).
 */
export function resolveCurrentTimelineState(
  blocks: TimeBlock[],
  assignments: WeeklyAssignment[],
  nowMinuteOfDay: number,
): TimelineState {
  const sorted = [...blocks].sort(compareChronological);
  if (sorted.length === 0) {
    return {
      status: 'idle',
      currentBlock: null,
      currentAssignment: null,
      nextBlock: null,
      nextAssignment: null,
      remainingMin: 0,
    };
  }

  const assignmentBySlot = new Map<number, WeeklyAssignment>();
  for (const assignment of assignments) {
    if (!assignmentBySlot.has(assignment.slotIndex)) {
      assignmentBySlot.set(assignment.slotIndex, assignment);
    }
  }

  const findAssignment = (block: TimeBlock | null): WeeklyAssignment | null => {
    if (!block || block.blockType !== 'class_slot' || block.slotIndex === null) {
      return null;
    }
    return assignmentBySlot.get(block.slotIndex) ?? null;
  };

  if (nowMinuteOfDay < sorted[0].startMin) {
    return {
      status: 'idle',
      currentBlock: null,
      currentAssignment: null,
      nextBlock: sorted[0],
      nextAssignment: findAssignment(sorted[0]),
      remainingMin: sorted[0].startMin - nowMinuteOfDay,
    };
  }

  for (let i = 0; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const next = sorted[i + 1] ?? null;

    if (curr.startMin <= nowMinuteOfDay && nowMinuteOfDay < curr.endMin) {
      return {
        status: 'in_block',
        currentBlock: curr,
        currentAssignment: findAssignment(curr),
        nextBlock: next,
        nextAssignment: findAssignment(next),
        remainingMin: curr.endMin - nowMinuteOfDay,
      };
    }

    if (next && curr.endMin <= nowMinuteOfDay && nowMinuteOfDay < next.startMin) {
      return {
        status: 'break',
        currentBlock: null,
        currentAssignment: null,
        nextBlock: next,
        nextAssignment: findAssignment(next),
        remainingMin: next.startMin - nowMinuteOfDay,
      };
    }
  }

  return {
    status: 'idle',
    currentBlock: null,
    currentAssignment: null,
    nextBlock: null,
    nextAssignment: null,
    remainingMin: 0,
  };
}

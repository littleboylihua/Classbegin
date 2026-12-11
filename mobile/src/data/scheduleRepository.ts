import { createDefaultScheduleBundle } from '../domain/defaultSchedule';
import { validateTimeBlocks } from '../domain/scheduleEngine';
import {
  BellSoundId,
  BlockType,
  EditScope,
  ScheduleSnapshot,
  ScheduleTemplate,
  SectionGroup,
  TimeBlock,
  ValidationViolation,
  WeeklyAssignment,
} from '../domain/types';
import { SqliteLike } from './database';

export interface ScheduleSnapshotPayload {
  templates: ScheduleTemplate[];
  blocksByTemplateId: Record<string, TimeBlock[]>;
  weekdayMap: Record<number, string>;
  assignments: WeeklyAssignment[];
}

export interface FullScheduleState extends ScheduleSnapshotPayload {
  snapshots: ScheduleSnapshot[];
}

export interface SaveBlocksResult {
  templateId: string;
  overflowAssignments: WeeklyAssignment[];
}

export class ScheduleValidationError extends Error {
  readonly violations: ValidationViolation[];

  constructor(violations: ValidationViolation[]) {
    super(
      `Invalid schedule time blocks (${violations.length} violation(s)): ` +
        violations.map((v) => `[${v.code}] ${v.message}`).join('; '),
    );
    this.name = 'ScheduleValidationError';
    this.violations = violations;
  }
}

interface TemplateRow {
  id: string;
  name: string;
  default_class_min: number;
  default_break_min: number;
  is_default: number;
  updated_at: number;
}

interface TimeBlockRow {
  id: string;
  template_id: string;
  section_group: string;
  block_type: string;
  slot_index: number | null;
  title: string;
  start_min: number;
  end_min: number;
  sort_order: number;
  start_bell_sound: string | null;
  end_bell_sound: string | null;
}

interface WeekdayMapRow {
  day_of_week: number;
  template_id: string;
}

interface AssignmentRow {
  id: string;
  day_of_week: number;
  slot_index: number;
  subject: string;
  task_detail: string | null;
  syllabus_item_id: string | null;
  source_ref: string | null;
  color_hex: string;
}

interface SnapshotRow {
  id: string;
  reason: string;
  payload_json: string;
  created_at: number;
}

const WEEKDAY_LABELS: Record<number, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

let idSequence = 0;

function nextUniqueId(prefix: string, timestamp: number): string {
  idSequence += 1;
  return `${prefix}_${timestamp}_${idSequence}`;
}

function assertValidDayOfWeek(dayOfWeek: number): void {
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7) {
    throw new Error(`Invalid dayOfWeek ${dayOfWeek}; expected integer 1..7.`);
  }
}

function assertValidBlocks(blocks: TimeBlock[]): void {
  const violations = validateTimeBlocks(blocks);
  if (violations.length > 0) {
    throw new ScheduleValidationError(violations);
  }
}

function assertValidStatePayload(state: ScheduleSnapshotPayload): void {
  const templateIds = new Set<string>();
  for (const tpl of state.templates) {
    if (templateIds.has(tpl.id)) {
      throw new Error(`Duplicate template id "${tpl.id}" in schedule state.`);
    }
    templateIds.add(tpl.id);
  }

  for (const [templateId, blocks] of Object.entries(state.blocksByTemplateId)) {
    if (!templateIds.has(templateId)) {
      throw new Error(`blocksByTemplateId references unknown template "${templateId}".`);
    }
    assertValidBlocks(blocks);
  }

  for (const [dayKey, templateId] of Object.entries(state.weekdayMap)) {
    assertValidDayOfWeek(Number(dayKey));
    if (!templateIds.has(templateId)) {
      throw new Error(`weekdayMap[${dayKey}] references unknown template "${templateId}".`);
    }
  }

  const assignmentIds = new Set<string>();
  const slotKeys = new Set<string>();
  for (const assignment of state.assignments) {
    if (assignmentIds.has(assignment.id)) {
      throw new Error(`Duplicate assignment id "${assignment.id}" in schedule state.`);
    }
    assignmentIds.add(assignment.id);
    assertValidDayOfWeek(assignment.dayOfWeek);
    if (!Number.isInteger(assignment.slotIndex) || assignment.slotIndex <= 0) {
      throw new Error(`Invalid assignment slotIndex ${assignment.slotIndex}.`);
    }
    const key = `${assignment.dayOfWeek}:${assignment.slotIndex}`;
    if (slotKeys.has(key)) {
      throw new Error(`Duplicate assignment for day ${assignment.dayOfWeek}, slot ${assignment.slotIndex}.`);
    }
    slotKeys.add(key);
  }
}

function mapTemplateRow(row: TemplateRow): ScheduleTemplate {
  return {
    id: row.id,
    name: row.name,
    defaultClassMin: row.default_class_min,
    defaultBreakMin: row.default_break_min,
    isDefault: Boolean(row.is_default),
    updatedAt: row.updated_at,
  };
}

function mapTimeBlockRow(row: TimeBlockRow): TimeBlock {
  return {
    id: row.id,
    templateId: row.template_id,
    sectionGroup: row.section_group as SectionGroup,
    blockType: row.block_type as BlockType,
    slotIndex: row.slot_index ?? null,
    title: row.title,
    startMin: row.start_min,
    endMin: row.end_min,
    sortOrder: row.sort_order,
    startBellSound: (row.start_bell_sound as BellSoundId | null) ?? null,
    endBellSound: (row.end_bell_sound as BellSoundId | null) ?? null,
  };
}

function mapAssignmentRow(row: AssignmentRow): WeeklyAssignment {
  return {
    id: row.id,
    dayOfWeek: row.day_of_week,
    slotIndex: row.slot_index,
    subject: row.subject,
    taskDetail: row.task_detail ?? null,
    syllabusItemId: row.syllabus_item_id ?? null,
    sourceRef: row.source_ref ?? null,
    colorHex: row.color_hex,
  };
}

function mapSnapshotRow(row: SnapshotRow): ScheduleSnapshot {
  return {
    id: row.id,
    reason: row.reason,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
  };
}

async function readSchedulePayload(db: SqliteLike): Promise<ScheduleSnapshotPayload> {
  const templateRows = await db.getAllAsync<TemplateRow>(
    `SELECT id, name, default_class_min, default_break_min, is_default, updated_at
     FROM schedule_templates
     ORDER BY is_default DESC, updated_at ASC, id ASC`,
  );
  const blockRows = await db.getAllAsync<TimeBlockRow>(
    `SELECT id, template_id, section_group, block_type, slot_index, title,
            start_min, end_min, sort_order, start_bell_sound, end_bell_sound
     FROM time_blocks
     ORDER BY template_id ASC, sort_order ASC, start_min ASC, id ASC`,
  );
  const weekdayRows = await db.getAllAsync<WeekdayMapRow>(
    `SELECT day_of_week, template_id
     FROM weekday_template_map
     ORDER BY day_of_week ASC`,
  );
  const assignmentRows = await db.getAllAsync<AssignmentRow>(
    `SELECT id, day_of_week, slot_index, subject, task_detail, syllabus_item_id, source_ref, color_hex
     FROM weekly_assignments
     ORDER BY day_of_week ASC, slot_index ASC, id ASC`,
  );

  const templates = templateRows.map(mapTemplateRow);
  const blocksByTemplateId: Record<string, TimeBlock[]> = {};
  for (const tpl of templates) {
    blocksByTemplateId[tpl.id] = [];
  }
  for (const row of blockRows) {
    const block = mapTimeBlockRow(row);
    if (!blocksByTemplateId[block.templateId]) {
      blocksByTemplateId[block.templateId] = [];
    }
    blocksByTemplateId[block.templateId].push(block);
  }

  const weekdayMap: Record<number, string> = {};
  for (const row of weekdayRows) {
    weekdayMap[row.day_of_week] = row.template_id;
  }

  return {
    templates,
    blocksByTemplateId,
    weekdayMap,
    assignments: assignmentRows.map(mapAssignmentRow),
  };
}

async function insertTemplateInTx(db: SqliteLike, template: ScheduleTemplate): Promise<void> {
  await db.runAsync(
    `INSERT INTO schedule_templates
       (id, name, default_class_min, default_break_min, is_default, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      template.id,
      template.name,
      template.defaultClassMin,
      template.defaultBreakMin,
      template.isDefault ? 1 : 0,
      template.updatedAt,
    ],
  );
}

async function insertBlocksInTx(
  db: SqliteLike,
  templateId: string,
  blocks: TimeBlock[],
): Promise<void> {
  for (const block of blocks) {
    await db.runAsync(
      `INSERT INTO time_blocks
         (id, template_id, section_group, block_type, slot_index, title,
          start_min, end_min, sort_order, start_bell_sound, end_bell_sound)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        block.id,
        templateId,
        block.sectionGroup,
        block.blockType,
        block.slotIndex,
        block.title,
        block.startMin,
        block.endMin,
        block.sortOrder,
        block.startBellSound,
        block.endBellSound,
      ],
    );
  }
}

function stripTemplatePrefix(blockId: string, sourceTemplateId: string): string {
  const prefix = `${sourceTemplateId}:`;
  return blockId.startsWith(prefix) ? blockId.slice(prefix.length) : blockId;
}

function scopeBlockForTemplate(
  block: TimeBlock,
  targetTemplateId: string,
  forceRescope: boolean,
): TimeBlock {
  const isForeignTemplate = block.templateId !== '' && block.templateId !== targetTemplateId;
  if (!forceRescope && !isForeignTemplate) {
    return {
      ...block,
      templateId: targetTemplateId,
    };
  }
  const baseId = block.templateId !== '' ? stripTemplatePrefix(block.id, block.templateId) : block.id;
  return {
    ...block,
    id: `${targetTemplateId}:${baseId}`,
    templateId: targetTemplateId,
  };
}

async function insertAssignmentInTx(db: SqliteLike, assignment: WeeklyAssignment): Promise<void> {
  await db.runAsync(
    `INSERT INTO weekly_assignments
       (id, day_of_week, slot_index, subject, task_detail, syllabus_item_id, source_ref, color_hex)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      assignment.id,
      assignment.dayOfWeek,
      assignment.slotIndex,
      assignment.subject,
      assignment.taskDetail,
      assignment.syllabusItemId,
      assignment.sourceRef,
      assignment.colorHex,
    ],
  );
}

async function insertSnapshotInTx(
  db: SqliteLike,
  reason: string,
  nowMs: number,
): Promise<ScheduleSnapshot> {
  const payload = await readSchedulePayload(db);
  const snapshot: ScheduleSnapshot = {
    id: nextUniqueId('snap', nowMs),
    reason,
    payloadJson: JSON.stringify(payload),
    createdAt: nowMs,
  };
  await db.runAsync(
    `INSERT INTO schedule_snapshots (id, reason, payload_json, created_at)
     VALUES (?, ?, ?, ?)`,
    [snapshot.id, snapshot.reason, snapshot.payloadJson, snapshot.createdAt],
  );
  return snapshot;
}

async function replaceScheduleStateInTx(
  db: SqliteLike,
  nextState: ScheduleSnapshotPayload,
): Promise<void> {
  // Delete children referencing schedule_templates without ON DELETE CASCADE first.
  await db.execAsync('DELETE FROM weekday_template_map;');
  await db.execAsync('DELETE FROM time_blocks;');
  await db.execAsync('DELETE FROM schedule_templates;');
  await db.execAsync('DELETE FROM weekly_assignments;');

  for (const template of nextState.templates) {
    await insertTemplateInTx(db, template);
    const blocks = nextState.blocksByTemplateId[template.id] ?? [];
    await insertBlocksInTx(db, template.id, blocks);
  }

  const dayEntries = Object.entries(nextState.weekdayMap).sort(
    ([a], [b]) => Number(a) - Number(b),
  );
  for (const [dayKey, templateId] of dayEntries) {
    await db.runAsync(
      `INSERT INTO weekday_template_map (day_of_week, template_id) VALUES (?, ?)`,
      [Number(dayKey), templateId],
    );
  }

  for (const assignment of nextState.assignments) {
    await insertAssignmentInTx(db, assignment);
  }
}

/**
 * SQLite persistence repository for schedule templates, time blocks, weekday bindings,
 * slot-index-safe weekly assignments, and atomic undo snapshots.
 */
export class ScheduleRepository {
  constructor(private readonly db: SqliteLike) {}

  /**
   * Seeds the default 9-segment / 8-lesson schedule once if no templates exist yet.
   */
  async seedIfEmpty(nowMs = Date.now()): Promise<boolean> {
    let seeded = false;
    await this.db.withTransactionAsync(async () => {
      const existing = await this.db.getFirstAsync<{ count: number }>(
        'SELECT COUNT(*) AS count FROM schedule_templates',
      );
      if ((existing?.count ?? 0) > 0) {
        return;
      }

      const bundle = createDefaultScheduleBundle(nowMs);
      await insertTemplateInTx(this.db, bundle.template);
      await insertBlocksInTx(this.db, bundle.template.id, bundle.blocks);

      for (let day = 1; day <= 7; day += 1) {
        await this.db.runAsync(
          `INSERT INTO weekday_template_map (day_of_week, template_id) VALUES (?, ?)`,
          [day, bundle.weekdayMap[day]],
        );
      }
      seeded = true;
    });
    return seeded;
  }

  async getFullState(): Promise<FullScheduleState> {
    const payload = await readSchedulePayload(this.db);
    const snapshots = await this.listSnapshots();
    return { ...payload, snapshots };
  }

  /**
   * Validates and persists edited time blocks for a weekday with explicit scope isolation
   * ('day_only' auto-clones shared templates) and preserves out-of-range slot assignments.
   */
  async saveBlocksWithScope(
    dayOfWeek: number,
    blocks: TimeBlock[],
    scope: EditScope,
    snapshotReason?: string,
    nowMs = Date.now(),
  ): Promise<SaveBlocksResult> {
    assertValidDayOfWeek(dayOfWeek);
    assertValidBlocks(blocks);

    let targetTemplateId = '';
    let overflowAssignments: WeeklyAssignment[] = [];

    await this.db.withTransactionAsync(async () => {
      const binding = await this.db.getFirstAsync<WeekdayMapRow>(
        'SELECT day_of_week, template_id FROM weekday_template_map WHERE day_of_week = ?',
        [dayOfWeek],
      );
      if (!binding) {
        throw new Error(`No schedule template bound to dayOfWeek ${dayOfWeek}.`);
      }

      const currentTemplate = await this.db.getFirstAsync<TemplateRow>(
        `SELECT id, name, default_class_min, default_break_min, is_default, updated_at
         FROM schedule_templates WHERE id = ?`,
        [binding.template_id],
      );
      if (!currentTemplate) {
        throw new Error(`Bound template "${binding.template_id}" does not exist.`);
      }

      if (snapshotReason !== undefined && snapshotReason.length > 0) {
        await insertSnapshotInTx(this.db, snapshotReason, nowMs);
      }

      const sharedRows = await this.db.getAllAsync<{ day_of_week: number }>(
        `SELECT day_of_week FROM weekday_template_map
         WHERE template_id = ? ORDER BY day_of_week ASC`,
        [binding.template_id],
      );
      const boundDays = sharedRows.map((r) => r.day_of_week);
      const shouldClone = scope === 'day_only' && boundDays.length > 1;
      let affectedDays: number[];

      if (shouldClone) {
        targetTemplateId = nextUniqueId(`tpl_day${dayOfWeek}`, nowMs);
        const clonedTemplate: ScheduleTemplate = {
          id: targetTemplateId,
          name: `${WEEKDAY_LABELS[dayOfWeek]}自定义`,
          defaultClassMin: currentTemplate.default_class_min,
          defaultBreakMin: currentTemplate.default_break_min,
          isDefault: false,
          updatedAt: nowMs,
        };
        await insertTemplateInTx(this.db, clonedTemplate);
        await this.db.runAsync(
          `UPDATE weekday_template_map SET template_id = ? WHERE day_of_week = ?`,
          [targetTemplateId, dayOfWeek],
        );
        affectedDays = [dayOfWeek];
      } else {
        targetTemplateId = binding.template_id;
        await this.db.runAsync(
          `UPDATE schedule_templates SET updated_at = ? WHERE id = ?`,
          [nowMs, targetTemplateId],
        );
        await this.db.runAsync(`DELETE FROM time_blocks WHERE template_id = ?`, [targetTemplateId]);
        affectedDays = boundDays;
      }

      const blocksToPersist = blocks.map((block) =>
        scopeBlockForTemplate(block, targetTemplateId, shouldClone),
      );
      await insertBlocksInTx(this.db, targetTemplateId, blocksToPersist);

      const validSlotSet = new Set<number>();
      for (const block of blocksToPersist) {
        if (block.blockType === 'class_slot' && block.slotIndex !== null) {
          validSlotSet.add(block.slotIndex);
        }
      }

      if (affectedDays.length > 0) {
        const placeholders = affectedDays.map(() => '?').join(', ');
        const rows = await this.db.getAllAsync<AssignmentRow>(
          `SELECT id, day_of_week, slot_index, subject, task_detail, syllabus_item_id, source_ref, color_hex
           FROM weekly_assignments
           WHERE day_of_week IN (${placeholders})
           ORDER BY day_of_week ASC, slot_index ASC, id ASC`,
          affectedDays,
        );
        overflowAssignments = rows
          .filter((row) => !validSlotSet.has(row.slot_index))
          .map(mapAssignmentRow);
      }
    });

    return { templateId: targetTemplateId, overflowAssignments };
  }

  async upsertAssignment(assignment: WeeklyAssignment): Promise<void> {
    assertValidDayOfWeek(assignment.dayOfWeek);
    await this.db.withTransactionAsync(async () => {
      const existingById = await this.db.getFirstAsync<{
        day_of_week: number;
        slot_index: number;
      }>(
        `SELECT day_of_week, slot_index FROM weekly_assignments WHERE id = ?`,
        [assignment.id],
      );
      if (
        existingById &&
        (existingById.day_of_week !== assignment.dayOfWeek ||
          existingById.slot_index !== assignment.slotIndex)
      ) {
        throw new Error(
          `Duplicate assignment id "${assignment.id}" already belongs to day ${existingById.day_of_week}, slot ${existingById.slot_index}.`,
        );
      }

      if (existingById) {
        await this.db.runAsync(
          `UPDATE weekly_assignments
           SET subject = ?, task_detail = ?, syllabus_item_id = ?, source_ref = ?, color_hex = ?
           WHERE id = ?`,
          [
            assignment.subject,
            assignment.taskDetail,
            assignment.syllabusItemId,
            assignment.sourceRef,
            assignment.colorHex,
            assignment.id,
          ],
        );
        return;
      }

      await this.db.runAsync(
        `INSERT INTO weekly_assignments
           (id, day_of_week, slot_index, subject, task_detail, syllabus_item_id, source_ref, color_hex)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day_of_week, slot_index) DO UPDATE SET
           subject = excluded.subject,
           task_detail = excluded.task_detail,
           syllabus_item_id = excluded.syllabus_item_id,
           source_ref = excluded.source_ref,
           color_hex = excluded.color_hex`,
        [
          assignment.id,
          assignment.dayOfWeek,
          assignment.slotIndex,
          assignment.subject,
          assignment.taskDetail,
          assignment.syllabusItemId,
          assignment.sourceRef,
          assignment.colorHex,
        ],
      );
    });
  }

  async deleteAssignment(dayOfWeek: number, slotIndex: number): Promise<void> {
    assertValidDayOfWeek(dayOfWeek);
    await this.db.runAsync(
      `DELETE FROM weekly_assignments WHERE day_of_week = ? AND slot_index = ?`,
      [dayOfWeek, slotIndex],
    );
  }

  async saveSnapshot(reason: string, nowMs = Date.now()): Promise<ScheduleSnapshot> {
    let created: ScheduleSnapshot | null = null;
    await this.db.withTransactionAsync(async () => {
      created = await insertSnapshotInTx(this.db, reason, nowMs);
    });
    if (!created) {
      throw new Error('Failed to persist schedule snapshot.');
    }
    return created;
  }

  async listSnapshots(): Promise<ScheduleSnapshot[]> {
    const rows = await this.db.getAllAsync<SnapshotRow>(
      `SELECT id, reason, payload_json, created_at
       FROM schedule_snapshots
       ORDER BY created_at DESC, rowid DESC`,
    );
    return rows.map(mapSnapshotRow);
  }

  /**
   * Atomically restores templates, blocks, weekday bindings, and assignments from a snapshot.
   */
  async restoreSnapshot(snapshotId: string): Promise<void> {
    const row = await this.db.getFirstAsync<SnapshotRow>(
      `SELECT id, reason, payload_json, created_at
       FROM schedule_snapshots WHERE id = ?`,
      [snapshotId],
    );
    if (!row) {
      throw new Error(`Snapshot "${snapshotId}" not found.`);
    }

    const parsed = JSON.parse(row.payload_json) as ScheduleSnapshotPayload;
    assertValidStatePayload(parsed);

    await this.db.withTransactionAsync(async () => {
      await replaceScheduleStateInTx(this.db, parsed);
    });
  }

  /**
   * Transactional snapshot + full schedule state write gate (shared by Phase 2 AI Diff apply).
   */
  async applyFullStateAtomically(
    nextState: ScheduleSnapshotPayload,
    snapshotReason: string,
    nowMs = Date.now(),
  ): Promise<ScheduleSnapshot> {
    assertValidStatePayload(nextState);

    let snapshot: ScheduleSnapshot | null = null;
    await this.db.withTransactionAsync(async () => {
      snapshot = await insertSnapshotInTx(this.db, snapshotReason, nowMs);
      await replaceScheduleStateInTx(this.db, nextState);
    });

    if (!snapshot) {
      throw new Error('Failed to apply schedule state atomically.');
    }
    return snapshot;
  }

  async getPreference(key: string): Promise<string | null> {
    const row = await this.db.getFirstAsync<{ value: string | null }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [key],
    );
    return row?.value ?? null;
  }

  async setPreference(key: string, value: string | null): Promise<void> {
    if (value === null) {
      await this.db.runAsync('DELETE FROM app_preferences WHERE key = ?', [key]);
      return;
    }
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }
}

import { ScheduleSnapshotPayload } from '../data/scheduleRepository';
import {
  AttendanceLog,
  AttendanceStatus,
  BellSoundId,
  BlockType,
  ScheduleTemplate,
  SectionGroup,
  TimeBlock,
  WeeklyAssignment,
} from '../domain/types';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AiRequestOptions {
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}

export interface AiHealthStatus {
  online: boolean;
  model: string | null;
}

export type AiValidationViolationCode =
  | 'INVALID_RANGE'
  | 'OVERLAP'
  | 'INVALID_SLOT_INDEX'
  | 'MISSING_PROTECTED_ROUTINE'
  | 'LESSON_COUNT_MISMATCH'
  | 'MISSING_TEMPLATE';

export interface AiValidationViolation {
  code: AiValidationViolationCode;
  message: string;
  blockIds: string[];
  dayOfWeek: number | null;
}

export type ScheduleDiffOpType =
  | 'update_block'
  | 'clone_template'
  | 'assign_course'
  | 'swap_courses'
  | 'clear_slot'
  | 'batch_duration';

export interface ScheduleDiffOp {
  op: ScheduleDiffOpType;
  description: string;
  dayOfWeek: number | null;
  slotIndex: number | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface SchedulePlanProposal {
  proposalId: string;
  summary: string;
  reasoning: string;
  diffOps: ScheduleDiffOp[];
  proposedState: ScheduleSnapshotPayload;
  referencedSyllabusItemIds: string[];
  repairAttempts: number;
}

export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  model: string;
}

export interface PlannerStreamEvent {
  event: 'stage' | 'violation' | 'proposal' | 'error';
  stage: string | null;
  repairAttempts: number;
  violations: AiValidationViolation[];
  proposal: SchedulePlanProposal | null;
  message: string | null;
  usage: UsageStats | null;
}

export interface ChatEditStreamEvent {
  event: 'tool_call' | 'tool_result' | 'message' | 'proposal' | 'error';
  toolCallId: string | null;
  toolName: string | null;
  toolArgs: Record<string, unknown> | null;
  toolResult: Record<string, unknown> | null;
  content: string | null;
  proposal: SchedulePlanProposal | null;
  violations: AiValidationViolation[];
  usage: UsageStats | null;
}

export interface SyllabusDocument {
  id: string;
  filename: string;
  subject: string;
  pageCount: number;
  chunkCount: number;
  createdAt: number;
}

export type SyllabusItemStatus = 'pending' | 'scheduled' | 'completed';

export interface SyllabusItem {
  id: string;
  documentId: string;
  title: string;
  subject: string;
  estimatedLessons: number;
  sourceRef: string;
  status: SyllabusItemStatus;
  sortOrder: number;
}

export interface SubjectMetric {
  subject: string;
  total: number;
  completed: number;
  partial: number;
  missed: number;
  skipped: number;
  completionRate: number;
}

export interface SlotMetric {
  slotIndex: number;
  total: number;
  completed: number;
  missed: number;
  lateCount: number;
  avgLateMinutes: number;
  completionRate: number;
}

export interface AttendanceMetrics {
  totalLogged: number;
  completedCount: number;
  partialCount: number;
  missedCount: number;
  skippedCount: number;
  onTimeCount: number;
  completionRate: number;
  onTimeRate: number;
  bySubject: SubjectMetric[];
  bySlot: SlotMetric[];
  worstSlotIndex: number | null;
  bestSlotIndex: number | null;
  overloadSubjects: string[];
}

export interface WeeklyReflectionResponse {
  lowDataMode: boolean;
  metrics: AttendanceMetrics;
  summary: string;
  insights: string[];
  recommendedActions: string[];
  adjustmentProposal: SchedulePlanProposal | null;
  completedSyllabusCandidates: string[];
  usage: UsageStats | null;
}

export interface BackendScheduleTemplateDTO {
  id: string;
  name: string;
  default_class_min: number;
  default_break_min: number;
  is_default: boolean;
  updated_at: number;
}

export interface BackendTimeBlockDTO {
  id: string;
  template_id: string;
  section_group: SectionGroup;
  block_type: BlockType;
  slot_index: number | null;
  title: string;
  start_min: number;
  end_min: number;
  sort_order: number;
  start_bell_sound: BellSoundId | null;
  end_bell_sound: BellSoundId | null;
}

export interface BackendWeeklyAssignmentDTO {
  id: string;
  day_of_week: number;
  slot_index: number;
  subject: string;
  task_detail: string | null;
  syllabus_item_id: string | null;
  source_ref: string | null;
  color_hex: string;
}

export interface BackendAttendanceLogDTO {
  id: string;
  date_str: string;
  day_of_week: number;
  slot_index: number;
  subject: string;
  checked_in_at: number | null;
  late_minutes: number;
  completion_status: AttendanceStatus;
  note: string | null;
  created_at: number;
}

export interface BackendScheduleStateDTO {
  templates: BackendScheduleTemplateDTO[];
  blocks_by_template_id: Record<string, BackendTimeBlockDTO[]>;
  weekday_map: Record<string, string>;
  assignments: BackendWeeklyAssignmentDTO[];
}

export interface BackendSyllabusItemDTO {
  id: string;
  document_id: string;
  title: string;
  subject: string;
  estimated_lessons: number;
  source_ref: string;
  status: SyllabusItemStatus;
  sort_order: number;
}

export class AiClientError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AiClientError';
    this.status = status;
  }
}

const DEFAULT_HEALTH_TIMEOUT_MS = 3500;

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new AiClientError('AI 后端地址不能为空');
  }
  return trimmed;
}

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  const fn = fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (!fn) {
    throw new AiClientError('当前运行环境不支持 fetch 网络请求');
  }
  return fn;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new AiClientError(`后端字段 ${field} 格式无效，期望字符串`);
  }
  return value;
}

function asNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asString(value, field);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AiClientError(`后端字段 ${field} 格式无效，期望数字`);
  }
  return value;
}

function asNullableNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asNumber(value, field);
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function deserializeUsageStats(raw: unknown): UsageStats | null {
  if (!isRecord(raw)) {
    return null;
  }
  return {
    promptTokens: typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0,
    completionTokens: typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0,
    totalTokens: typeof raw.total_tokens === 'number' ? raw.total_tokens : 0,
    latencyMs: typeof raw.latency_ms === 'number' ? raw.latency_ms : 0,
    model: typeof raw.model === 'string' ? raw.model : '',
  };
}

function deserializeValidationViolations(raw: unknown): AiValidationViolation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item) => ({
      code: asString(item.code, 'violations[].code') as AiValidationViolationCode,
      message: asString(item.message, 'violations[].message'),
      blockIds: asStringArray(item.block_ids),
      dayOfWeek: asNullableNumber(item.day_of_week, 'violations[].day_of_week'),
    }));
}

/**
 * Serializes mobile camelCase schedule state into Python `ScheduleStateDTO` (snake_case).
 */
export function serializeScheduleStateToBackend(
  state: ScheduleSnapshotPayload,
): BackendScheduleStateDTO {
  const templates: BackendScheduleTemplateDTO[] = state.templates.map((tpl) => ({
    id: tpl.id,
    name: tpl.name,
    default_class_min: tpl.defaultClassMin,
    default_break_min: tpl.defaultBreakMin,
    is_default: tpl.isDefault,
    updated_at: tpl.updatedAt,
  }));

  const blocks_by_template_id: Record<string, BackendTimeBlockDTO[]> = {};
  for (const [templateId, blocks] of Object.entries(state.blocksByTemplateId)) {
    blocks_by_template_id[templateId] = blocks.map((block) => ({
      id: block.id,
      template_id: block.templateId,
      section_group: block.sectionGroup,
      block_type: block.blockType,
      slot_index: block.slotIndex,
      title: block.title,
      start_min: block.startMin,
      end_min: block.endMin,
      sort_order: block.sortOrder,
      start_bell_sound: block.startBellSound,
      end_bell_sound: block.endBellSound,
    }));
  }

  const weekday_map: Record<string, string> = {};
  for (const [dayKey, templateId] of Object.entries(state.weekdayMap)) {
    const dayNum = Number(dayKey);
    if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 7 && typeof templateId === 'string') {
      weekday_map[String(dayNum)] = templateId;
    }
  }

  const assignments: BackendWeeklyAssignmentDTO[] = state.assignments.map((asg) => ({
    id: asg.id,
    day_of_week: asg.dayOfWeek,
    slot_index: asg.slotIndex,
    subject: asg.subject,
    task_detail: asg.taskDetail,
    syllabus_item_id: asg.syllabusItemId,
    source_ref: asg.sourceRef,
    color_hex: asg.colorHex,
  }));

  return {
    templates,
    blocks_by_template_id,
    weekday_map,
    assignments,
  };
}

/**
 * Deserializes Python `ScheduleStateDTO` (snake_case) into mobile domain types (camelCase).
 */
export function deserializeScheduleStateFromBackend(raw: unknown): ScheduleSnapshotPayload {
  if (!isRecord(raw)) {
    throw new AiClientError('后端 ScheduleStateDTO 响应不是对象');
  }
  if (!Array.isArray(raw.templates)) {
    throw new AiClientError('后端 ScheduleStateDTO 缺少 templates 数组');
  }
  if (!isRecord(raw.blocks_by_template_id)) {
    throw new AiClientError('后端 ScheduleStateDTO 缺少 blocks_by_template_id 对象');
  }
  if (!isRecord(raw.weekday_map)) {
    throw new AiClientError('后端 ScheduleStateDTO 缺少 weekday_map 对象');
  }
  if (!Array.isArray(raw.assignments)) {
    throw new AiClientError('后端 ScheduleStateDTO 缺少 assignments 数组');
  }

  const templates: ScheduleTemplate[] = raw.templates.map((item, idx) => {
    if (!isRecord(item)) {
      throw new AiClientError(`templates[${idx}] 格式无效`);
    }
    return {
      id: asString(item.id, `templates[${idx}].id`),
      name: asString(item.name, `templates[${idx}].name`),
      defaultClassMin:
        typeof item.default_class_min === 'number' ? item.default_class_min : 50,
      defaultBreakMin:
        typeof item.default_break_min === 'number' ? item.default_break_min : 10,
      isDefault: asBoolean(item.is_default, false),
      updatedAt: typeof item.updated_at === 'number' ? item.updated_at : 0,
    };
  });

  const blocksByTemplateId: Record<string, TimeBlock[]> = {};
  for (const [templateId, rawBlocks] of Object.entries(raw.blocks_by_template_id)) {
    if (!Array.isArray(rawBlocks)) {
      throw new AiClientError(`blocks_by_template_id[${templateId}] 必须是数组`);
    }
    blocksByTemplateId[templateId] = rawBlocks.map((item, idx) => {
      if (!isRecord(item)) {
        throw new AiClientError(`blocks_by_template_id[${templateId}][${idx}] 格式无效`);
      }
      return {
        id: asString(item.id, `blocks[${idx}].id`),
        templateId: asString(item.template_id, `blocks[${idx}].template_id`),
        sectionGroup: asString(item.section_group, `blocks[${idx}].section_group`) as SectionGroup,
        blockType: asString(item.block_type, `blocks[${idx}].block_type`) as BlockType,
        slotIndex: asNullableNumber(item.slot_index, `blocks[${idx}].slot_index`),
        title: asString(item.title, `blocks[${idx}].title`),
        startMin: asNumber(item.start_min, `blocks[${idx}].start_min`),
        endMin: asNumber(item.end_min, `blocks[${idx}].end_min`),
        sortOrder: typeof item.sort_order === 'number' ? item.sort_order : idx + 1,
        startBellSound: asNullableString(
          item.start_bell_sound,
          `blocks[${idx}].start_bell_sound`,
        ) as BellSoundId | null,
        endBellSound: asNullableString(
          item.end_bell_sound,
          `blocks[${idx}].end_bell_sound`,
        ) as BellSoundId | null,
      };
    });
  }

  const weekdayMap: Record<number, string> = {};
  for (const [dayKey, tplId] of Object.entries(raw.weekday_map)) {
    const dayNum = Number(dayKey);
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 7) {
      throw new AiClientError(`weekday_map 键 "${dayKey}" 无效，期望 1..7`);
    }
    weekdayMap[dayNum] = asString(tplId, `weekday_map[${dayKey}]`);
  }

  const assignments: WeeklyAssignment[] = raw.assignments.map((item, idx) => {
    if (!isRecord(item)) {
      throw new AiClientError(`assignments[${idx}] 格式无效`);
    }
    return {
      id: asString(item.id, `assignments[${idx}].id`),
      dayOfWeek: asNumber(item.day_of_week, `assignments[${idx}].day_of_week`),
      slotIndex: asNumber(item.slot_index, `assignments[${idx}].slot_index`),
      subject: asString(item.subject, `assignments[${idx}].subject`),
      taskDetail: asNullableString(item.task_detail, `assignments[${idx}].task_detail`),
      syllabusItemId: asNullableString(
        item.syllabus_item_id,
        `assignments[${idx}].syllabus_item_id`,
      ),
      sourceRef: asNullableString(item.source_ref, `assignments[${idx}].source_ref`),
      colorHex: typeof item.color_hex === 'string' ? item.color_hex : '#2563EB',
    };
  });

  return {
    templates,
    blocksByTemplateId,
    weekdayMap,
    assignments,
  };
}

/**
 * Deserializes Python `SchedulePlanProposal` (snake_case) into mobile `SchedulePlanProposal`.
 */
export function deserializePlanProposalFromBackend(raw: unknown): SchedulePlanProposal {
  if (!isRecord(raw)) {
    throw new AiClientError('后端 SchedulePlanProposal 响应不是对象');
  }
  const rawDiffOps = Array.isArray(raw.diff_ops) ? raw.diff_ops : [];
  const diffOps: ScheduleDiffOp[] = rawDiffOps.map((item, idx) => {
    if (!isRecord(item)) {
      throw new AiClientError(`diff_ops[${idx}] 格式无效`);
    }
    return {
      op: asString(item.op, `diff_ops[${idx}].op`) as ScheduleDiffOpType,
      description: asString(item.description, `diff_ops[${idx}].description`),
      dayOfWeek: asNullableNumber(item.day_of_week, `diff_ops[${idx}].day_of_week`),
      slotIndex: asNullableNumber(item.slot_index, `diff_ops[${idx}].slot_index`),
      before: isRecord(item.before) ? item.before : null,
      after: isRecord(item.after) ? item.after : null,
    };
  });

  return {
    proposalId: asString(raw.proposal_id, 'proposal_id'),
    summary: asString(raw.summary, 'summary'),
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
    diffOps,
    proposedState: deserializeScheduleStateFromBackend(raw.proposed_state),
    referencedSyllabusItemIds: asStringArray(raw.referenced_syllabus_item_ids),
    repairAttempts: typeof raw.repair_attempts === 'number' ? raw.repair_attempts : 0,
  };
}

/**
 * Serializes mobile `AttendanceLog[]` into Python `AttendanceLogDTO[]`.
 */
export function serializeAttendanceLogsToBackend(
  logs: AttendanceLog[],
): BackendAttendanceLogDTO[] {
  return logs.map((log) => ({
    id: log.id,
    date_str: log.dateStr,
    day_of_week: log.dayOfWeek,
    slot_index: log.slotIndex,
    subject: log.subject,
    checked_in_at: log.checkedInAt,
    late_minutes: log.lateMinutes,
    completion_status: log.completionStatus,
    note: log.note,
    created_at: log.createdAt,
  }));
}

export function serializeSyllabusItemsToBackend(
  items: SyllabusItem[],
): BackendSyllabusItemDTO[] {
  return items.map((item) => ({
    id: item.id,
    document_id: item.documentId,
    title: item.title,
    subject: item.subject,
    estimated_lessons: item.estimatedLessons,
    source_ref: item.sourceRef,
    status: item.status,
    sort_order: item.sortOrder,
  }));
}

export function deserializeSyllabusDocumentFromBackend(raw: unknown): SyllabusDocument {
  if (!isRecord(raw)) {
    throw new AiClientError('后端 SyllabusDocumentDTO 响应不是对象');
  }
  return {
    id: asString(raw.id, 'document.id'),
    filename: asString(raw.filename, 'document.filename'),
    subject: asString(raw.subject, 'document.subject'),
    pageCount: typeof raw.page_count === 'number' ? raw.page_count : 1,
    chunkCount: typeof raw.chunk_count === 'number' ? raw.chunk_count : 0,
    createdAt: typeof raw.created_at === 'number' ? raw.created_at : 0,
  };
}

export function deserializeSyllabusItemFromBackend(raw: unknown): SyllabusItem {
  if (!isRecord(raw)) {
    throw new AiClientError('后端 SyllabusItemDTO 响应不是对象');
  }
  return {
    id: asString(raw.id, 'item.id'),
    documentId: asString(raw.document_id, 'item.document_id'),
    title: asString(raw.title, 'item.title'),
    subject: asString(raw.subject, 'item.subject'),
    estimatedLessons: typeof raw.estimated_lessons === 'number' ? raw.estimated_lessons : 1,
    sourceRef: typeof raw.source_ref === 'string' ? raw.source_ref : '',
    status: (typeof raw.status === 'string' ? raw.status : 'pending') as SyllabusItemStatus,
    sortOrder: typeof raw.sort_order === 'number' ? raw.sort_order : 0,
  };
}

export function deserializeWeeklyReflectionFromBackend(raw: unknown): WeeklyReflectionResponse {
  if (!isRecord(raw)) {
    throw new AiClientError('后端 WeeklyReflectionResponse 响应不是对象');
  }
  if (!isRecord(raw.metrics)) {
    throw new AiClientError('后端 WeeklyReflectionResponse 缺少 metrics');
  }
  const m = raw.metrics;
  const bySubject: SubjectMetric[] = Array.isArray(m.by_subject)
    ? m.by_subject.filter(isRecord).map((s) => ({
        subject: asString(s.subject, 'metrics.by_subject[].subject'),
        total: asNumber(s.total, 'metrics.by_subject[].total'),
        completed: asNumber(s.completed, 'metrics.by_subject[].completed'),
        partial: asNumber(s.partial, 'metrics.by_subject[].partial'),
        missed: asNumber(s.missed, 'metrics.by_subject[].missed'),
        skipped: asNumber(s.skipped, 'metrics.by_subject[].skipped'),
        completionRate: asNumber(s.completion_rate, 'metrics.by_subject[].completion_rate'),
      }))
    : [];

  const bySlot: SlotMetric[] = Array.isArray(m.by_slot)
    ? m.by_slot.filter(isRecord).map((s) => ({
        slotIndex: asNumber(s.slot_index, 'metrics.by_slot[].slot_index'),
        total: asNumber(s.total, 'metrics.by_slot[].total'),
        completed: asNumber(s.completed, 'metrics.by_slot[].completed'),
        missed: asNumber(s.missed, 'metrics.by_slot[].missed'),
        lateCount: asNumber(s.late_count, 'metrics.by_slot[].late_count'),
        avgLateMinutes: asNumber(s.avg_late_minutes, 'metrics.by_slot[].avg_late_minutes'),
        completionRate: asNumber(s.completion_rate, 'metrics.by_slot[].completion_rate'),
      }))
    : [];

  return {
    lowDataMode: asBoolean(raw.low_data_mode, false),
    metrics: {
      totalLogged: asNumber(m.total_logged, 'metrics.total_logged'),
      completedCount: asNumber(m.completed_count, 'metrics.completed_count'),
      partialCount: asNumber(m.partial_count, 'metrics.partial_count'),
      missedCount: asNumber(m.missed_count, 'metrics.missed_count'),
      skippedCount: asNumber(m.skipped_count, 'metrics.skipped_count'),
      onTimeCount: asNumber(m.on_time_count, 'metrics.on_time_count'),
      completionRate: asNumber(m.completion_rate, 'metrics.completion_rate'),
      onTimeRate: asNumber(m.on_time_rate, 'metrics.on_time_rate'),
      bySubject,
      bySlot,
      worstSlotIndex: asNullableNumber(m.worst_slot_index, 'metrics.worst_slot_index'),
      bestSlotIndex: asNullableNumber(m.best_slot_index, 'metrics.best_slot_index'),
      overloadSubjects: asStringArray(m.overload_subjects),
    },
    summary: asString(raw.summary, 'summary'),
    insights: asStringArray(raw.insights),
    recommendedActions: asStringArray(raw.recommended_actions),
    adjustmentProposal:
      raw.adjustment_proposal !== null && raw.adjustment_proposal !== undefined
        ? deserializePlanProposalFromBackend(raw.adjustment_proposal)
        : null,
    completedSyllabusCandidates: asStringArray(raw.completed_syllabus_candidates),
    usage: deserializeUsageStats(raw.usage),
  };
}

/**
 * Chunk-safe Server-Sent Events parser handling `\r\n`, `\r`, `\n`, partial frames,
 * comments, UTF-8 BOM, and multi-line `data:` payloads across arbitrary chunks.
 */
export function createSseEventParser(
  onEvent: (eventName: string, dataText: string) => void,
): { feed: (chunk: string) => void; finish: () => void } {
  let lineBuffer = '';
  let eventName = 'message';
  let dataLines: string[] = [];
  let pendingCr = false;
  let isFirstChunk = true;

  const dispatchIfBuffered = () => {
    if (dataLines.length > 0) {
      const currentEvent = eventName || 'message';
      const payload = dataLines.join('\n');
      eventName = 'message';
      dataLines = [];
      onEvent(currentEvent, payload);
    } else {
      eventName = 'message';
    }
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatchIfBuffered();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }
    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    feed(rawChunk: string): void {
      if (!rawChunk) {
        return;
      }
      let chunk = rawChunk;
      if (isFirstChunk) {
        isFirstChunk = false;
        if (chunk.startsWith('\uFEFF')) {
          chunk = chunk.slice(1);
        }
      }

      let idx = 0;
      if (pendingCr) {
        pendingCr = false;
        if (chunk.startsWith('\n')) {
          idx = 1;
        }
      }

      for (; idx < chunk.length; idx += 1) {
        const ch = chunk[idx];
        if (ch === '\r') {
          processLine(lineBuffer);
          lineBuffer = '';
          if (idx + 1 < chunk.length && chunk[idx + 1] === '\n') {
            idx += 1;
          } else if (idx + 1 === chunk.length) {
            pendingCr = true;
          }
        } else if (ch === '\n') {
          processLine(lineBuffer);
          lineBuffer = '';
        } else {
          lineBuffer += ch;
        }
      }
    },

    finish(): void {
      pendingCr = false;
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = '';
      }
      dispatchIfBuffered();
    },
  };
}

/**
 * Convenience helper to parse an array of raw SSE text chunks into `{ event, data }[]`.
 */
export function parseSseChunks(chunks: string[]): Array<{ event: string; data: string }> {
  const events: Array<{ event: string; data: string }> = [];
  const parser = createSseEventParser((event, data) => {
    events.push({ event, data });
  });
  for (const chunk of chunks) {
    parser.feed(chunk);
  }
  parser.finish();
  return events;
}

async function extractErrorDetail(response: Response): Promise<string> {
  const fallback = `HTTP ${response.status}`;
  try {
    const text = await response.text();
    if (!text.trim()) {
      return fallback;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed) && typeof parsed.detail === 'string') {
        return `${fallback}: ${parsed.detail}`;
      }
    } catch {
      // Fall back to raw text
    }
    return `${fallback}: ${text.slice(0, 240)}`;
  } catch {
    return fallback;
  }
}

export interface Utf8StreamDecoder {
  decode: (bytes?: Uint8Array, options?: { stream?: boolean }) => string;
  flush: () => string;
}

/**
 * Stateful RFC 3629 UTF-8 streaming decoder that handles multi-byte sequences
 * split across arbitrary chunks without Function.prototype.apply spread limits.
 */
export function createUtf8StreamDecoder(): Utf8StreamDecoder {
  let pendingCodePoint = 0;
  let bytesRemaining = 0;
  let minCodePoint = 0;

  const appendCodePoint = (out: string, cp: number): string => {
    if (cp <= 0xffff) {
      return out + String.fromCharCode(cp);
    }
    const offset = cp - 0x10000;
    return (
      out +
      String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff))
    );
  };

  const flush = (): string => {
    if (bytesRemaining > 0) {
      pendingCodePoint = 0;
      bytesRemaining = 0;
      minCodePoint = 0;
      return '\uFFFD';
    }
    return '';
  };

  const decode = (bytes?: Uint8Array, options?: { stream?: boolean }): string => {
    let out = '';
    if (bytes && bytes.length > 0) {
      for (let i = 0; i < bytes.length; i += 1) {
        const byte = bytes[i];
        if (bytesRemaining === 0) {
          if (byte <= 0x7f) {
            out += String.fromCharCode(byte);
          } else if (byte >= 0xc2 && byte <= 0xdf) {
            pendingCodePoint = byte & 0x1f;
            bytesRemaining = 1;
            minCodePoint = 0x80;
          } else if (byte >= 0xe0 && byte <= 0xef) {
            pendingCodePoint = byte & 0x0f;
            bytesRemaining = 2;
            minCodePoint = 0x800;
          } else if (byte >= 0xf0 && byte <= 0xf4) {
            pendingCodePoint = byte & 0x07;
            bytesRemaining = 3;
            minCodePoint = 0x10000;
          } else {
            out += '\uFFFD';
          }
        } else if ((byte & 0xc0) !== 0x80) {
          out += '\uFFFD';
          pendingCodePoint = 0;
          bytesRemaining = 0;
          minCodePoint = 0;
          i -= 1;
        } else {
          pendingCodePoint = (pendingCodePoint << 6) | (byte & 0x3f);
          bytesRemaining -= 1;
          if (bytesRemaining === 0) {
            const cp = pendingCodePoint;
            const minCp = minCodePoint;
            pendingCodePoint = 0;
            minCodePoint = 0;
            if (cp < minCp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
              out += '\uFFFD';
            } else {
              out = appendCodePoint(out, cp);
            }
          }
        }
      }
    }
    if (!options?.stream) {
      out += flush();
    }
    return out;
  };

  return { decode, flush };
}

async function consumeSseResponse(
  response: Response,
  onEvent: (eventName: string, dataText: string) => void,
): Promise<void> {
  if (!response.ok) {
    throw new AiClientError(await extractErrorDetail(response), response.status);
  }

  const parser = createSseEventParser(onEvent);
  const body = response.body as
    | { getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; releaseLock?: () => void } }
    | null
    | undefined;

  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder =
      typeof TextDecoder !== 'undefined'
        ? new TextDecoder('utf-8')
        : createUtf8StreamDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          const textChunk = decoder.decode(value, { stream: true });
          parser.feed(textChunk);
        }
      }
      const tail = decoder.decode();
      if (tail) {
        parser.feed(tail);
      }
      parser.finish();
      return;
    } finally {
      reader.releaseLock?.();
    }
  }

  // React Native fallback when response.body.getReader is unavailable
  const fullText = await response.text();
  parser.feed(fullText);
  parser.finish();
}

function deserializePlannerStreamEvent(
  eventName: string,
  dataText: string,
): PlannerStreamEvent {
  const raw = JSON.parse(dataText) as unknown;
  if (!isRecord(raw)) {
    throw new AiClientError('SSE PlannerStreamEvent 格式无效');
  }
  const event = (
    typeof raw.event === 'string' ? raw.event : eventName
  ) as PlannerStreamEvent['event'];

  return {
    event,
    stage: asNullableString(raw.stage, 'stage'),
    repairAttempts: typeof raw.repair_attempts === 'number' ? raw.repair_attempts : 0,
    violations: deserializeValidationViolations(raw.violations),
    proposal:
      raw.proposal !== null && raw.proposal !== undefined
        ? deserializePlanProposalFromBackend(raw.proposal)
        : null,
    message: asNullableString(raw.message, 'message'),
    usage: deserializeUsageStats(raw.usage),
  };
}

function deserializeChatEditStreamEvent(
  eventName: string,
  dataText: string,
): ChatEditStreamEvent {
  const raw = JSON.parse(dataText) as unknown;
  if (!isRecord(raw)) {
    throw new AiClientError('SSE ChatEditStreamEvent 格式无效');
  }
  const event = (
    typeof raw.event === 'string' ? raw.event : eventName
  ) as ChatEditStreamEvent['event'];

  return {
    event,
    toolCallId: asNullableString(raw.tool_call_id, 'tool_call_id'),
    toolName: asNullableString(raw.tool_name, 'tool_name'),
    toolArgs: isRecord(raw.tool_args) ? raw.tool_args : null,
    toolResult: isRecord(raw.tool_result) ? raw.tool_result : null,
    content: asNullableString(raw.content, 'content'),
    proposal:
      raw.proposal !== null && raw.proposal !== undefined
        ? deserializePlanProposalFromBackend(raw.proposal)
        : null,
    violations: deserializeValidationViolations(raw.violations),
    usage: deserializeUsageStats(raw.usage),
  };
}

/**
 * Probes `GET /api/v1/health` with timeout protection.
 * Never throws on network failure, timeout, or non-200 status.
 */
export async function probeHealth(
  baseUrl: string,
  options?: { timeoutMs?: number; fetchImpl?: FetchLike },
): Promise<AiHealthStatus> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  let normalizedUrl: string;
  let fetchFn: FetchLike;
  try {
    normalizedUrl = normalizeBaseUrl(baseUrl);
    fetchFn = resolveFetch(options?.fetchImpl);
  } catch {
    return { online: false, model: null };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timerId =
    controller && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    const response = await fetchFn(`${normalizedUrl}/api/v1/health`, {
      method: 'GET',
      signal: controller?.signal,
    });
    if (!response.ok) {
      return { online: false, model: null };
    }
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload) || payload.status !== 'ok') {
      return { online: false, model: null };
    }
    const model =
      typeof payload.model === 'string' && payload.model.trim().length > 0
        ? payload.model.trim()
        : null;
    return { online: true, model };
  } catch {
    return { online: false, model: null };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Streams `POST /api/v1/schedule/generate` Plan -> Verify -> Repair events over SSE.
 */
export async function streamGenerateSchedule(
  baseUrl: string,
  params: {
    state: ScheduleSnapshotPayload;
    goal: string;
    syllabusItems?: SyllabusItem[];
    protectedGroups?: string[] | null;
    targetDailyLessons?: number | null;
    maxRetries?: number;
  },
  onEvent: (event: PlannerStreamEvent) => void,
  options?: AiRequestOptions,
): Promise<SchedulePlanProposal | null> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const response = await fetchFn(`${normalizedUrl}/api/v1/schedule/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      state: serializeScheduleStateToBackend(params.state),
      goal: params.goal,
      syllabus_items: serializeSyllabusItemsToBackend(params.syllabusItems ?? []),
      protected_groups: params.protectedGroups ?? null,
      target_daily_lessons: params.targetDailyLessons ?? null,
      max_retries: params.maxRetries ?? 3,
    }),
    signal: options?.signal,
  });

  let finalProposal: SchedulePlanProposal | null = null;
  let errorMessage: string | null = null;

  await consumeSseResponse(response, (eventName, dataText) => {
    if (!dataText.trim()) {
      return;
    }
    const parsed = deserializePlannerStreamEvent(eventName, dataText);
    onEvent(parsed);
    if (parsed.event === 'proposal' && parsed.proposal) {
      finalProposal = parsed.proposal;
    } else if (parsed.event === 'error') {
      errorMessage = parsed.message ?? 'AI 智能排课生成失败';
    }
  });

  if (errorMessage) {
    throw new AiClientError(errorMessage);
  }

  return finalProposal;
}

/**
 * Streams `POST /api/v1/schedule/chat-edit` Tool Calling events over SSE.
 */
export async function streamChatEdit(
  baseUrl: string,
  params: {
    sessionId: string;
    message: string;
    state: ScheduleSnapshotPayload;
    protectedGroups?: string[] | null;
  },
  onEvent: (event: ChatEditStreamEvent) => void,
  options?: AiRequestOptions,
): Promise<{ reply: string; proposal: SchedulePlanProposal | null }> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const response = await fetchFn(`${normalizedUrl}/api/v1/schedule/chat-edit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      session_id: params.sessionId,
      message: params.message,
      state: serializeScheduleStateToBackend(params.state),
      protected_groups: params.protectedGroups ?? null,
    }),
    signal: options?.signal,
  });

  let reply = '';
  let finalProposal: SchedulePlanProposal | null = null;
  let errorMessage: string | null = null;

  await consumeSseResponse(response, (eventName, dataText) => {
    if (!dataText.trim()) {
      return;
    }
    const parsed = deserializeChatEditStreamEvent(eventName, dataText);
    onEvent(parsed);
    if (parsed.event === 'message' && parsed.content !== null) {
      reply = parsed.content;
    } else if (parsed.event === 'proposal') {
      if (parsed.content !== null) {
        reply = parsed.content;
      }
      if (parsed.proposal) {
        finalProposal = parsed.proposal;
      }
    } else if (parsed.event === 'error') {
      errorMessage = parsed.content ?? 'AI 对话调课失败';
    }
  });

  if (errorMessage) {
    throw new AiClientError(errorMessage);
  }

  return { reply, proposal: finalProposal };
}

/**
 * Fetches persisted syllabus documents and decomposed backlog items (`GET /api/v1/syllabus`).
 */
export async function fetchSyllabus(
  baseUrl: string,
  params?: { documentId?: string; status?: SyllabusItemStatus },
  options?: AiRequestOptions,
): Promise<{ documents: SyllabusDocument[]; items: SyllabusItem[] }> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const queryParts: string[] = [];
  if (params?.documentId) {
    queryParts.push(`document_id=${encodeURIComponent(params.documentId)}`);
  }
  if (params?.status) {
    queryParts.push(`status=${encodeURIComponent(params.status)}`);
  }
  const query = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';

  const response = await fetchFn(`${normalizedUrl}/api/v1/syllabus${query}`, {
    method: 'GET',
    signal: options?.signal,
  });
  if (!response.ok) {
    throw new AiClientError(await extractErrorDetail(response), response.status);
  }
  const payload = (await response.json()) as unknown;
  if (!isRecord(payload)) {
    throw new AiClientError('后端 syllabus 列表响应格式无效');
  }

  const documents = Array.isArray(payload.documents)
    ? payload.documents.map(deserializeSyllabusDocumentFromBackend)
    : [];
  const items = Array.isArray(payload.items)
    ? payload.items.map(deserializeSyllabusItemFromBackend)
    : [];
  return { documents, items };
}

export function buildMultipartFormBody(fields: {
  filename: string;
  content: string;
  subject?: string;
  lessonMinutes: number;
}): { boundary: string; body: string } {
  const safeFilename = fields.filename.replace(/[\r\n"]/g, '_').trim() || 'study_outline.md';
  let boundary = `----ClassBeginBoundary${Date.now().toString(36)}`;
  while (
    fields.content.includes(boundary) ||
    fields.filename.includes(boundary) ||
    safeFilename.includes(boundary) ||
    (fields.subject ? fields.subject.includes(boundary) : false)
  ) {
    boundary += 'x';
  }
  const lowerFilename = safeFilename.toLowerCase();
  const contentType =
    lowerFilename.endsWith('.md') || lowerFilename.endsWith('.markdown')
      ? 'text/markdown; charset=utf-8'
      : 'text/plain; charset=utf-8';

  const parts: string[] = [
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n` +
      `${fields.content}\r\n`,
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="lesson_minutes"\r\n\r\n` +
      `${fields.lessonMinutes}\r\n`,
  ];

  if (fields.subject && fields.subject.trim().length > 0) {
    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="subject"\r\n\r\n` +
        `${fields.subject.trim()}\r\n`,
    );
  }

  parts.push(`--${boundary}--\r\n`);
  return { boundary, body: parts.join('') };
}

/**
 * Uploads Markdown/TXT study syllabus text via RFC 7578 multipart form (`POST /api/v1/syllabus/upload`).
 */
export async function uploadSyllabusText(
  baseUrl: string,
  params: {
    filename: string;
    content: string;
    subject?: string;
    lessonMinutes?: number;
  },
  options?: AiRequestOptions,
): Promise<{ document: SyllabusDocument; items: SyllabusItem[] }> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const { boundary, body } = buildMultipartFormBody({
    filename: params.filename,
    content: params.content,
    subject: params.subject,
    lessonMinutes: params.lessonMinutes ?? 50,
  });

  const response = await fetchFn(`${normalizedUrl}/api/v1/syllabus/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new AiClientError(await extractErrorDetail(response), response.status);
  }

  const payload = (await response.json()) as unknown;
  if (!isRecord(payload)) {
    throw new AiClientError('后端 syllabus/upload 响应格式无效');
  }

  return {
    document: deserializeSyllabusDocumentFromBackend(payload.document),
    items: Array.isArray(payload.items)
      ? payload.items.map(deserializeSyllabusItemFromBackend)
      : [],
  };
}

/**
 * Updates a syllabus backlog item's completion status (`PATCH /api/v1/syllabus/{item_id}`).
 */
export async function updateSyllabusItemStatus(
  baseUrl: string,
  itemId: string,
  status: SyllabusItemStatus,
  options?: AiRequestOptions,
): Promise<SyllabusItem> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const response = await fetchFn(
    `${normalizedUrl}/api/v1/syllabus/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status }),
      signal: options?.signal,
    },
  );
  if (!response.ok) {
    throw new AiClientError(await extractErrorDetail(response), response.status);
  }
  const payload = (await response.json()) as unknown;
  return deserializeSyllabusItemFromBackend(payload);
}

/**
 * Requests deterministic attendance metrics & weekly reflection (`POST /api/v1/reflection/weekly`).
 */
export async function fetchWeeklyReflection(
  baseUrl: string,
  params: {
    logs: AttendanceLog[];
    state: ScheduleSnapshotPayload;
  },
  options?: AiRequestOptions,
): Promise<WeeklyReflectionResponse> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const fetchFn = resolveFetch(options?.fetchImpl);

  const response = await fetchFn(`${normalizedUrl}/api/v1/reflection/weekly`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      logs: serializeAttendanceLogsToBackend(params.logs),
      state: serializeScheduleStateToBackend(params.state),
    }),
    signal: options?.signal,
  });
  if (!response.ok) {
    throw new AiClientError(await extractErrorDetail(response), response.status);
  }
  const payload = (await response.json()) as unknown;
  return deserializeWeeklyReflectionFromBackend(payload);
}

/**
 * Core domain types for ClassBegin mobile offline timetable and bell scheduler.
 */

export type SectionGroup =
  | 'wakeup'
  | 'breakfast'
  | 'morning_read'
  | 'morning_class'
  | 'lunch'
  | 'nap'
  | 'afternoon_class'
  | 'dinner'
  | 'evening_study'
  | 'custom';

export type BlockType = 'routine' | 'class_slot';

export type BellSoundId = 'class_start' | 'class_end' | 'prep_bell' | 'gentle_chime';

export type EditScope = 'template' | 'day_only';

export interface ScheduleTemplate {
  id: string;
  name: string;
  defaultClassMin: number;
  defaultBreakMin: number;
  isDefault: boolean;
  updatedAt: number;
}

export interface TimeBlock {
  id: string;
  templateId: string;
  sectionGroup: SectionGroup;
  blockType: BlockType;
  slotIndex: number | null;
  title: string;
  startMin: number;
  endMin: number;
  sortOrder: number;
  startBellSound: BellSoundId | null;
  endBellSound: BellSoundId | null;
}

export interface WeeklyAssignment {
  id: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  taskDetail: string | null;
  syllabusItemId: string | null;
  sourceRef: string | null;
  colorHex: string;
}

export type AttendanceStatus = 'completed' | 'partial' | 'missed' | 'skipped';

export interface AttendanceLog {
  id: string;
  dateStr: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  checkedInAt: number | null;
  lateMinutes: number;
  completionStatus: AttendanceStatus;
  note: string | null;
  createdAt: number;
}

export interface ScheduleSnapshot {
  id: string;
  reason: string;
  payloadJson: string;
  createdAt: number;
}

export interface BellEvent {
  id: string;
  dateStr: string;
  triggerAtMs: number;
  blockId: string;
  edge: 'start' | 'end';
  sound: BellSoundId;
  title: string;
  body: string;
}

export type ValidationViolationCode = 'INVALID_RANGE' | 'OVERLAP' | 'INVALID_SLOT_INDEX';

export interface ValidationViolation {
  code: ValidationViolationCode;
  message: string;
  blockIds: string[];
}

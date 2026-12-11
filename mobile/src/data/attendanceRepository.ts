import { AttendanceLog, AttendanceStatus } from '../domain/types';
import { SqliteLike } from './database';

export interface RecordCheckInParams {
  id: string;
  dateStr: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  checkedInAt: number;
  lateMinutes: number;
  createdAt?: number;
}

export interface RecordCompletionParams {
  id: string;
  dateStr: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  completionStatus: AttendanceStatus;
  note: string | null;
  checkedInAt?: number | null;
  lateMinutes?: number;
  createdAt?: number;
}

export interface WeeklyAttendanceStats {
  totalLogged: number;
  completedCount: number;
  partialCount: number;
  missedCount: number;
  onTimeCount: number;
  completionRate: number;
  onTimeRate: number;
}

interface AttendanceLogRow {
  id: string;
  date_str: string;
  day_of_week: number;
  slot_index: number;
  subject: string;
  checked_in_at: number | null;
  late_minutes: number | null;
  completion_status: string;
  note: string | null;
  created_at: number;
}

function mapAttendanceRow(row: AttendanceLogRow): AttendanceLog {
  return {
    id: row.id,
    dateStr: row.date_str,
    dayOfWeek: row.day_of_week,
    slotIndex: row.slot_index,
    subject: row.subject,
    checkedInAt: row.checked_in_at ?? null,
    lateMinutes: row.late_minutes ?? 0,
    completionStatus: row.completion_status as AttendanceStatus,
    note: row.note ?? null,
    createdAt: row.created_at,
  };
}

/**
 * SQLite persistence repository for class check-ins, post-class completion notes,
 * and weekly attendance/on-time statistics.
 */
export class AttendanceRepository {
  constructor(private readonly db: SqliteLike) {}

  private async findExistingForSlot(
    dateStr: string,
    slotIndex: number,
  ): Promise<AttendanceLogRow | null> {
    return this.db.getFirstAsync<AttendanceLogRow>(
      `SELECT id, date_str, day_of_week, slot_index, subject,
              checked_in_at, late_minutes, completion_status, note, created_at
       FROM attendance_logs
       WHERE date_str = ? AND slot_index = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
      [dateStr, slotIndex],
    );
  }

  private async insertLog(log: AttendanceLog): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO attendance_logs
         (id, date_str, day_of_week, slot_index, subject,
          checked_in_at, late_minutes, completion_status, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        log.id,
        log.dateStr,
        log.dayOfWeek,
        log.slotIndex,
        log.subject,
        log.checkedInAt,
        log.lateMinutes,
        log.completionStatus,
        log.note,
        log.createdAt,
      ],
    );
  }

  async recordCheckIn(params: RecordCheckInParams): Promise<AttendanceLog> {
    const lateMinutes = Math.max(0, params.lateMinutes);
    const existing = await this.findExistingForSlot(params.dateStr, params.slotIndex);

    if (existing) {
      await this.db.runAsync(
        `UPDATE attendance_logs
         SET subject = ?, checked_in_at = ?, late_minutes = ?
         WHERE id = ?`,
        [params.subject, params.checkedInAt, lateMinutes, existing.id],
      );
      return {
        ...mapAttendanceRow(existing),
        subject: params.subject,
        checkedInAt: params.checkedInAt,
        lateMinutes,
      };
    }

    const createdAt = params.createdAt ?? params.checkedInAt;
    const log: AttendanceLog = {
      id: params.id,
      dateStr: params.dateStr,
      dayOfWeek: params.dayOfWeek,
      slotIndex: params.slotIndex,
      subject: params.subject,
      checkedInAt: params.checkedInAt,
      lateMinutes,
      completionStatus: 'partial',
      note: null,
      createdAt,
    };

    await this.insertLog(log);
    return log;
  }

  async recordCompletion(params: RecordCompletionParams): Promise<AttendanceLog> {
    const existing = await this.findExistingForSlot(params.dateStr, params.slotIndex);

    if (existing) {
      const checkedInAt =
        params.checkedInAt !== undefined ? params.checkedInAt : (existing.checked_in_at ?? null);
      const lateMinutes =
        params.lateMinutes !== undefined
          ? Math.max(0, params.lateMinutes)
          : (existing.late_minutes ?? 0);

      await this.db.runAsync(
        `UPDATE attendance_logs
         SET subject = ?, checked_in_at = ?, late_minutes = ?, completion_status = ?, note = ?
         WHERE id = ?`,
        [
          params.subject,
          checkedInAt,
          lateMinutes,
          params.completionStatus,
          params.note,
          existing.id,
        ],
      );

      return {
        ...mapAttendanceRow(existing),
        subject: params.subject,
        checkedInAt,
        lateMinutes,
        completionStatus: params.completionStatus,
        note: params.note,
      };
    }

    const createdAt = params.createdAt ?? Date.now();
    const log: AttendanceLog = {
      id: params.id,
      dateStr: params.dateStr,
      dayOfWeek: params.dayOfWeek,
      slotIndex: params.slotIndex,
      subject: params.subject,
      checkedInAt: params.checkedInAt ?? null,
      lateMinutes: Math.max(0, params.lateMinutes ?? 0),
      completionStatus: params.completionStatus,
      note: params.note,
      createdAt,
    };

    await this.insertLog(log);
    return log;
  }

  async getLogsInRange(startDateStr: string, endDateStr: string): Promise<AttendanceLog[]> {
    const rows = await this.db.getAllAsync<AttendanceLogRow>(
      `SELECT id, date_str, day_of_week, slot_index, subject,
              checked_in_at, late_minutes, completion_status, note, created_at
       FROM attendance_logs
       WHERE date_str >= ? AND date_str <= ?
       ORDER BY date_str ASC, slot_index ASC, created_at ASC`,
      [startDateStr, endDateStr],
    );
    return rows.map(mapAttendanceRow);
  }

  async getWeeklyStats(startDateStr: string, endDateStr: string): Promise<WeeklyAttendanceStats> {
    const logs = await this.getLogsInRange(startDateStr, endDateStr);
    const totalLogged = logs.length;

    let completedCount = 0;
    let partialCount = 0;
    let missedCount = 0;
    let onTimeCount = 0;

    for (const log of logs) {
      if (log.completionStatus === 'completed') {
        completedCount += 1;
      } else if (log.completionStatus === 'partial') {
        partialCount += 1;
      } else if (log.completionStatus === 'missed') {
        missedCount += 1;
      }

      if (
        log.checkedInAt !== null &&
        log.lateMinutes <= 0 &&
        log.completionStatus !== 'missed' &&
        log.completionStatus !== 'skipped'
      ) {
        onTimeCount += 1;
      }
    }

    return {
      totalLogged,
      completedCount,
      partialCount,
      missedCount,
      onTimeCount,
      completionRate: totalLogged > 0 ? completedCount / totalLogged : 0,
      onTimeRate: totalLogged > 0 ? onTimeCount / totalLogged : 0,
    };
  }
}

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { AttendanceRepository } from '../../src/data/attendanceRepository';
import { initDatabase, SqlBindValue, SqliteLike, SqliteRunResult } from '../../src/data/database';
import { ScheduleRepository } from '../../src/data/scheduleRepository';
import { buildRollingBellQueue } from '../../src/domain/bellQueue';
import { recalculateClassDurations } from '../../src/domain/scheduleEngine';
import { BellEvent, TimeBlock, WeeklyAssignment } from '../../src/domain/types';
import { syncBellQueue, NotifeeLike } from '../../src/services/bellScheduler';
import { handleIncomingBell } from '../../src/services/foregroundBell';
import { createAppStore } from '../../src/store/useAppStore';

function normalizeParams(params?: SqlBindValue[]): Array<number | string | Uint8Array | null> {
  if (!params || params.length === 0) {
    return [];
  }
  return params.map((value) => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    return value;
  });
}

async function createTestSqliteDb(): Promise<SqliteLike & { close: () => void }> {
  const SQL = await initSqlJs();
  const rawDb: SqlJsDatabase = new SQL.Database();
  let txDepth = 0;

  return {
    async execAsync(source: string): Promise<void> {
      rawDb.exec(source);
    },

    async runAsync(source: string, params?: SqlBindValue[]): Promise<SqliteRunResult> {
      const bound = normalizeParams(params);
      if (bound.length > 0) {
        rawDb.run(source, bound);
      } else {
        rawDb.run(source);
      }
      const changes = rawDb.getRowsModified();
      const rowIdRes = rawDb.exec('SELECT last_insert_rowid() AS id');
      const lastInsertRowId =
        rowIdRes.length > 0 && rowIdRes[0].values.length > 0
          ? Number(rowIdRes[0].values[0][0])
          : 0;
      return { changes, lastInsertRowId };
    },

    async getAllAsync<T>(source: string, params?: SqlBindValue[]): Promise<T[]> {
      const stmt = rawDb.prepare(source);
      try {
        const bound = normalizeParams(params);
        if (bound.length > 0) {
          stmt.bind(bound);
        }
        const rows: T[] = [];
        while (stmt.step()) {
          rows.push(stmt.getAsObject() as T);
        }
        return rows;
      } finally {
        stmt.free();
      }
    },

    async getFirstAsync<T>(source: string, params?: SqlBindValue[]): Promise<T | null> {
      const stmt = rawDb.prepare(source);
      try {
        const bound = normalizeParams(params);
        if (bound.length > 0) {
          stmt.bind(bound);
        }
        if (stmt.step()) {
          return stmt.getAsObject() as T;
        }
        return null;
      } finally {
        stmt.free();
      }
    },

    async withTransactionAsync(task: () => Promise<void>): Promise<void> {
      if (txDepth > 0) {
        const savepoint = `sp_${txDepth}`;
        txDepth += 1;
        rawDb.run(`SAVEPOINT ${savepoint}`);
        try {
          await task();
          rawDb.run(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (err) {
          rawDb.run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          rawDb.run(`RELEASE SAVEPOINT ${savepoint}`);
          throw err;
        } finally {
          txDepth -= 1;
        }
        return;
      }

      txDepth += 1;
      rawDb.run('BEGIN TRANSACTION');
      try {
        await task();
        rawDb.run('COMMIT');
      } catch (err) {
        try {
          rawDb.run('ROLLBACK');
        } catch {
          // Ignore if SQLite already rolled back
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    },

    close(): void {
      rawDb.close();
    },
  };
}

function createInMemoryNotifee(): {
  api: NotifeeLike;
  getScheduledTriggers: () => Map<string, { timestamp: number; title?: string; sound?: string }>;
} {
  const active = new Map<string, { timestamp: number; title?: string; sound?: string }>();
  const api: NotifeeLike = {
    async createChannel(channel) {
      return channel.id;
    },
    async getTriggerNotificationIds() {
      return Array.from(active.keys());
    },
    async cancelTriggerNotifications(notificationIds) {
      const ids = notificationIds ?? Array.from(active.keys());
      for (const id of ids) {
        active.delete(id);
      }
    },
    async createTriggerNotification(notification, trigger) {
      const id = notification.id ?? `auto_${active.size}`;
      active.set(id, {
        timestamp: trigger.timestamp,
        title: notification.title,
        sound: notification.android?.sound,
      });
      return id;
    },
  };
  return {
    api,
    getScheduledTriggers: () => active,
  };
}

function makeCourse(dayOfWeek: number, slotIndex: number, prefix: string): WeeklyAssignment {
  return {
    id: `asg_d${dayOfWeek}_s${slotIndex}`,
    dayOfWeek,
    slotIndex,
    subject: `${prefix}第${slotIndex}节`,
    taskDetail: `完成${prefix}任务${slotIndex}`,
    syllabusItemId: null,
    sourceRef: `考纲第${slotIndex}章`,
    colorHex: '#2563EB',
  };
}

describe('fullOfflineFlow end-to-end integration', () => {
  let db: SqliteLike & { close: () => void };
  let scheduleRepo: ScheduleRepository;
  let attendanceRepo: AttendanceRepository;

  beforeEach(async () => {
    db = await createTestSqliteDb();
    await initDatabase(db);
    scheduleRepo = new ScheduleRepository(db);
    attendanceRepo = new AttendanceRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it('bootstraps 9-segment schedule, isolates Wed 45m day_only edit, verifies 48h bells, records check-in, and undoes cleanly', async () => {
    // Tuesday 2026-12-15 07:30 local -> 48h covers Tue 12-15, all of Wed 12-16, and Thu 12-17 morning.
    let currentNow = new Date(2026, 11, 15, 7, 30, 0, 0);
    const notifee = createInMemoryNotifee();
    let latestSyncedEvents: BellEvent[] = [];

    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: async (events) => {
        latestSyncedEvents = events;
        return syncBellQueue(events, notifee.api, { now: () => currentNow.getTime() });
      },
      now: () => currentNow,
    });

    // 1. Bootstrap default 9-segment, 8-lesson schedule
    await store.getState().bootstrap();
    const initial = store.getState();
    expect(initial.initialized).toBe(true);
    expect(initial.templates).toHaveLength(1);
    const defaultTplId = initial.templates[0].id;
    const defaultBlocks = initial.blocksByTemplateId[defaultTplId];
    expect(defaultBlocks).toHaveLength(14);
    expect(new Set(defaultBlocks.map((b) => b.sectionGroup))).toEqual(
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

    // 2. Assign courses to Monday (1) and Wednesday (3) slots 1-8
    for (let slot = 1; slot <= 8; slot += 1) {
      await store.getState().upsertCourse(makeCourse(1, slot, '周一高数'));
      await store.getState().upsertCourse(makeCourse(3, slot, '周三英语'));
    }
    expect(store.getState().assignments).toHaveLength(16);

    // 3. Recalculate Wednesday durations to 45m class / 10m break and save with scope: 'day_only'
    const wedOriginalBlocks = store.getState().blocksByTemplateId[store.getState().weekdayMap[3]];
    const recalcOk = recalculateClassDurations(wedOriginalBlocks, 45, 10);
    expect(recalcOk.violations).toEqual([]);

    // Sanity check: 70m / 10m collision is flagged instead of silently overlapping
    const recalcCollision = recalculateClassDurations(wedOriginalBlocks, 70, 10);
    expect(recalcCollision.violations.some((v) => v.code === 'OVERLAP')).toBe(true);

    const saveResult = await store
      .getState()
      .updateBlocksWithScope(3, recalcOk.blocks, 'day_only', 'wed_45m_10m');
    expect(saveResult.overflowAssignments).toEqual([]);
    expect(saveResult.templateId).not.toBe(defaultTplId);

    // 4. Verify Monday stays 50m while Wednesday is 45m
    const afterWedEdit = store.getState();
    const monTplId = afterWedEdit.weekdayMap[1];
    const wedTplId = afterWedEdit.weekdayMap[3];
    expect(monTplId).toBe(defaultTplId);
    expect(wedTplId).toBe(saveResult.templateId);

    const monSlot1 = afterWedEdit.blocksByTemplateId[monTplId].find((b) => b.slotIndex === 1);
    const monSlot2 = afterWedEdit.blocksByTemplateId[monTplId].find((b) => b.slotIndex === 2);
    expect(monSlot1).toMatchObject({ startMin: 510, endMin: 560 }); // 08:30 - 09:20
    expect(monSlot2).toMatchObject({ startMin: 570, endMin: 620 }); // 09:30 - 10:20

    const wedSlot1 = afterWedEdit.blocksByTemplateId[wedTplId].find((b) => b.slotIndex === 1);
    const wedSlot2 = afterWedEdit.blocksByTemplateId[wedTplId].find((b) => b.slotIndex === 2);
    const wedSlot8 = afterWedEdit.blocksByTemplateId[wedTplId].find((b) => b.slotIndex === 8);
    expect(wedSlot1).toMatchObject({ startMin: 510, endMin: 555 }); // 08:30 - 09:15
    expect(wedSlot2).toMatchObject({ startMin: 565, endMin: 610 }); // 09:25 - 10:10
    expect(wedSlot8).toMatchObject({ startMin: 1165, endMin: 1210 }); // 19:25 - 20:10

    // 5. Verify 48h rolling bell queue triggers at exact Wednesday 45m times (and Monday stays 50m)
    const wedSlot1EndBell = latestSyncedEvents.find(
      (e) => e.dateStr === '2026-12-16' && e.edge === 'end' && e.title.includes('第1节下课：周三英语第1节'),
    );
    const wedSlot2StartBell = latestSyncedEvents.find(
      (e) => e.dateStr === '2026-12-16' && e.edge === 'start' && e.title.includes('第2节上课：周三英语第2节'),
    );
    expect(wedSlot1EndBell?.triggerAtMs).toBe(new Date(2026, 11, 16, 9, 15, 0, 0).getTime());
    expect(wedSlot2StartBell?.triggerAtMs).toBe(new Date(2026, 11, 16, 9, 25, 0, 0).getTime());
    expect(notifee.getScheduledTriggers().get(wedSlot1EndBell!.id)?.timestamp).toBe(
      new Date(2026, 11, 16, 9, 15, 0, 0).getTime(),
    );

    // Verify Monday's rolling bell queue independently remains 50m (09:20 end, 09:30 start)
    const mondayQueue = buildRollingBellQueue({
      now: new Date(2026, 11, 14, 6, 0, 0, 0),
      horizonHours: 24,
      getDayPlan: (dow) => {
        const tplId = afterWedEdit.weekdayMap[dow];
        return {
          blocks: tplId ? (afterWedEdit.blocksByTemplateId[tplId] ?? []) : [],
          assignments: afterWedEdit.assignments.filter((a) => a.dayOfWeek === dow),
        };
      },
    });
    const monSlot1EndBell = mondayQueue.find(
      (e) => e.dateStr === '2026-12-14' && e.edge === 'end' && e.title.includes('第1节下课：周一高数第1节'),
    );
    const monSlot2StartBell = mondayQueue.find(
      (e) => e.dateStr === '2026-12-14' && e.edge === 'start' && e.title.includes('第2节上课：周一高数第2节'),
    );
    expect(monSlot1EndBell?.triggerAtMs).toBe(new Date(2026, 11, 14, 9, 20, 0, 0).getTime());
    expect(monSlot2StartBell?.triggerAtMs).toBe(new Date(2026, 11, 14, 9, 30, 0, 0).getTime());

    // Foreground bell dedupe works with real queued bell event
    const playedSounds: string[] = [];
    const cancelledDisplayed: string[] = [];
    const fgOutcome = await handleIncomingBell(
      wedSlot2StartBell!,
      'active',
      {
        async play(sound) {
          playedSounds.push(sound);
        },
      },
      async (id) => {
        cancelledDisplayed.push(id);
      },
    );
    expect(fgOutcome).toBe('played_foreground');
    expect(playedSounds).toEqual(['class_start']);
    expect(cancelledDisplayed).toEqual([wedSlot2StartBell!.id]);

    // 6. Advance clock to Wednesday 08:30, check in & complete slot 1
    currentNow = new Date(2026, 11, 16, 8, 30, 0, 0);
    const checkInTime = currentNow.getTime();
    await store.getState().checkInCurrentClass({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 1,
      subject: '周三英语第1节',
      checkedInAt: checkInTime,
      lateMinutes: 0,
    });
    await store.getState().recordClassCompletion({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 1,
      subject: '周三英语第1节',
      completionStatus: 'completed',
      note: '精读两篇完成',
    });
    expect(store.getState().recentLogs).toHaveLength(1);
    expect(store.getState().weeklyStats).toMatchObject({
      totalLogged: 1,
      completedCount: 1,
      onTimeCount: 1,
      completionRate: 1,
      onTimeRate: 1,
    });

    // 7. Undo snapshot and confirm Wednesday reverts to 50m and bell queue reverts cleanly
    const undone = await store.getState().undoLastSnapshot();
    expect(undone).toBe(true);

    const restored = store.getState();
    expect(restored.templates).toHaveLength(1);
    expect(restored.weekdayMap[3]).toBe(defaultTplId);
    const revertedWedSlot1 = restored.blocksByTemplateId[defaultTplId].find((b) => b.slotIndex === 1);
    expect(revertedWedSlot1).toMatchObject({ startMin: 510, endMin: 560 });

    const revertedSlot1End = latestSyncedEvents.find(
      (e) => e.dateStr === '2026-12-16' && e.edge === 'end' && e.title.includes('第1节下课：周三英语第1节'),
    );
    const revertedSlot2Start = latestSyncedEvents.find(
      (e) => e.dateStr === '2026-12-16' && e.edge === 'start' && e.title.includes('第2节上课：周三英语第2节'),
    );
    expect(revertedSlot1End?.triggerAtMs).toBe(new Date(2026, 11, 16, 9, 20, 0, 0).getTime());
    expect(revertedSlot2Start?.triggerAtMs).toBe(new Date(2026, 11, 16, 9, 30, 0, 0).getTime());
    expect(restored.recentLogs).toHaveLength(1);
  });

  it('preserves overflow assignments when slots shrink and omits today bells under holiday mute', async () => {
    const wedMorning = new Date(2026, 11, 16, 6, 30, 0, 0);
    let synced: BellEvent[] = [];

    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: async (events) => {
        synced = events;
        return { cancelledCount: 0, scheduledCount: events.length };
      },
      now: () => wedMorning,
    });

    await store.getState().bootstrap();
    for (let slot = 1; slot <= 8; slot += 1) {
      await store.getState().upsertCourse(makeCourse(3, slot, '周三课程'));
    }

    const wedBlocks: TimeBlock[] = store
      .getState()
      .blocksByTemplateId[store.getState().weekdayMap[3]].filter(
        (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
      );

    await store.getState().updateBlocksWithScope(3, wedBlocks, 'day_only', 'wed_remove_evening');
    expect(store.getState().overflowWarnings.map((w) => w.slotIndex)).toEqual([7, 8]);

    await store.getState().toggleMuteToday();
    expect(store.getState().mutedDateStr).toBe('2026-12-16');
    expect(synced.some((e) => e.dateStr === '2026-12-16')).toBe(false);
    expect(synced.some((e) => e.dateStr === '2026-12-17')).toBe(true);

    await store.getState().undoLastSnapshot();
    expect(store.getState().overflowWarnings).toEqual([]);
    expect(store.getState().assignments.filter((a) => a.dayOfWeek === 3)).toHaveLength(8);
  });
});

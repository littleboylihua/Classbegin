import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { initDatabase, SqlBindValue, SqliteLike, SqliteRunResult } from '../../src/data/database';
import { AttendanceRepository } from '../../src/data/attendanceRepository';
import { ScheduleRepository } from '../../src/data/scheduleRepository';
import { BellEvent, TimeBlock, WeeklyAssignment } from '../../src/domain/types';
import { NotifeeLike, syncBellQueue } from '../../src/services/bellScheduler';
import {
  ATTENDANCE_STATUS_BADGES,
  createAppStore,
  DEFAULT_BACKEND_URL,
  useAppStore,
} from '../../src/store/useAppStore';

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
          // Ignore if SQLite already implicitly rolled back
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

function makeAssignment(dayOfWeek: number, slotIndex: number, subject: string): WeeklyAssignment {
  return {
    id: `asg_d${dayOfWeek}_s${slotIndex}`,
    dayOfWeek,
    slotIndex,
    subject,
    taskDetail: `${subject}专项练习`,
    syllabusItemId: null,
    sourceRef: `第${slotIndex}章`,
    colorHex: '#2563EB',
  };
}

describe('useAppStore / createAppStore', () => {
  let db: SqliteLike & { close: () => void };
  let scheduleRepo: ScheduleRepository;
  let attendanceRepo: AttendanceRepository;
  let syncedBatches: BellEvent[][];
  let syncBellsMock: jest.Mock<
    Promise<{ cancelledCount: number; scheduledCount: number }>,
    [BellEvent[]]
  >;

  beforeEach(async () => {
    db = await createTestSqliteDb();
    await initDatabase(db);
    scheduleRepo = new ScheduleRepository(db);
    attendanceRepo = new AttendanceRepository(db);
    syncedBatches = [];
    syncBellsMock = jest.fn(async (events: BellEvent[]) => {
      syncedBatches.push(events);
      return { cancelledCount: 0, scheduledCount: events.length };
    });
  });

  afterEach(() => {
    db.close();
  });

  it('bootstrap() seeds default schedule idempotently, loads state, and syncs 48h bell queue', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0); // Mon 2026-12-14 06:30
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => fixedNow,
    });

    expect(useAppStore.getState().initialized).toBe(false);
    expect(useAppStore.getState().backendUrl).toBe('http://10.0.2.2:8000');
    expect(ATTENDANCE_STATUS_BADGES.completed.label).toBe('已完成');
    expect(store.getState().initialized).toBe(false);
    expect(store.getState().backendUrl).toBe('http://10.0.2.2:8000');

    await store.getState().bootstrap();

    const state = store.getState();
    expect(state.initialized).toBe(true);
    expect(state.templates).toHaveLength(1);
    expect(state.templates[0].id).toBe('tpl_default_weekday');
    expect(state.blocksByTemplateId['tpl_default_weekday']).toHaveLength(14);
    expect(state.weekdayMap[1]).toBe('tpl_default_weekday');
    expect(state.weekdayMap[7]).toBe('tpl_default_weekday');
    expect(state.assignments).toEqual([]);
    expect(state.weeklyStats.totalLogged).toBe(0);

    expect(syncBellsMock).toHaveBeenCalledTimes(1);
    const firstBatch = syncedBatches[0];
    expect(firstBatch.length).toBeGreaterThan(0);
    expect(firstBatch[0]).toMatchObject({
      id: '2026-12-14:blk_wakeup:start',
      dateStr: '2026-12-14',
      sound: 'prep_bell',
    });

    await store.getState().bootstrap();
    expect(store.getState().templates).toHaveLength(1);
    expect(syncBellsMock).toHaveBeenCalledTimes(2);
  });

  it('upsertCourse() and deleteCourse() persist to SQLite and rebuild the bell queue', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0);
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => fixedNow,
    });
    await store.getState().bootstrap();

    await store.getState().upsertCourse({
      id: 'asg_mon_1',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '高等数学',
      taskDetail: '极限与连续习题',
      syllabusItemId: null,
      sourceRef: '第1章 1.2节',
      colorHex: '#2563EB',
    });

    expect(store.getState().assignments).toHaveLength(1);
    const persisted = await scheduleRepo.getFullState();
    expect(persisted.assignments[0].subject).toBe('高等数学');

    expect(syncBellsMock).toHaveBeenCalledTimes(2);
    const latestAfterUpsert = syncedBatches[syncedBatches.length - 1];
    const slot1Start = latestAfterUpsert.find((e) => e.id === '2026-12-14:blk_slot_1:start');
    expect(slot1Start?.title).toBe('第1节上课：高等数学');
    expect(slot1Start?.body).toBe('极限与连续习题');

    await store.getState().deleteCourse(1, 1);
    expect(store.getState().assignments).toEqual([]);
    const latestAfterDelete = syncedBatches[syncedBatches.length - 1];
    const slot1AfterDelete = latestAfterDelete.find((e) => e.id === '2026-12-14:blk_slot_1:start');
    expect(slot1AfterDelete?.title).toBe('第1节开始');
  });

  it('updateBlocksWithScope() isolates day_only edits, surfaces overflowWarnings, and rebuilds bells', async () => {
    const tuesdayMorning = new Date(2026, 11, 15, 10, 0, 0, 0); // Tue 2026-12-15 10:00 -> covers Wed 12-16
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => tuesdayMorning,
    });
    await store.getState().bootstrap();

    await store.getState().upsertCourse(makeAssignment(1, 1, '周一高数'));
    for (let slot = 1; slot <= 8; slot += 1) {
      await store.getState().upsertCourse(makeAssignment(3, slot, `周三课程${slot}`));
    }

    const defaultBlocks = store.getState().blocksByTemplateId['tpl_default_weekday'];
    const wedSixSlots: TimeBlock[] = defaultBlocks.filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
    );

    const result = await store
      .getState()
      .updateBlocksWithScope(3, wedSixSlots, 'day_only', 'wed_6_slots');

    expect(result.templateId).not.toBe('tpl_default_weekday');
    expect(result.overflowAssignments.map((a) => a.slotIndex)).toEqual([7, 8]);

    const state = store.getState();
    expect(state.weekdayMap[3]).toBe(result.templateId);
    expect(state.weekdayMap[1]).toBe('tpl_default_weekday');
    expect(state.overflowWarnings.map((a) => a.slotIndex)).toEqual([7, 8]);
    expect(state.snapshots).toHaveLength(1);
    expect(state.snapshots[0].reason).toBe('wed_6_slots');

    const latestBells = syncedBatches[syncedBatches.length - 1];
    const wedBells = latestBells.filter((e) => e.dateStr === '2026-12-16');
    expect(wedBells.some((e) => e.blockId.includes('blk_slot_7'))).toBe(false);
    expect(wedBells.some((e) => e.blockId.includes('blk_slot_8'))).toBe(false);
    expect(wedBells.some((e) => e.blockId.includes('blk_slot_6'))).toBe(true);

    store.getState().clearOverflowWarnings();
    expect(store.getState().overflowWarnings).toEqual([]);
  });

  it('toggleMuteToday() updates mutedDateStr and excludes today while keeping tomorrow bells, then restores', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0);
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => fixedNow,
    });
    await store.getState().bootstrap();

    await store.getState().toggleMuteToday();
    expect(store.getState().mutedDateStr).toBe('2026-12-14');

    const mutedBatch = syncedBatches[syncedBatches.length - 1];
    expect(mutedBatch.some((e) => e.dateStr === '2026-12-14')).toBe(false);
    expect(mutedBatch.some((e) => e.dateStr === '2026-12-15')).toBe(true);

    await store.getState().toggleMuteToday();
    expect(store.getState().mutedDateStr).toBeNull();

    const unmutedBatch = syncedBatches[syncedBatches.length - 1];
    expect(unmutedBatch.some((e) => e.dateStr === '2026-12-14')).toBe(true);
    expect(unmutedBatch.some((e) => e.dateStr === '2026-12-15')).toBe(true);
  });

  it('undoLastSnapshot() restores prior schedule state, clears overflowWarnings, and rebuilds bell queue', async () => {
    const tuesdayMorning = new Date(2026, 11, 15, 10, 0, 0, 0);
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => tuesdayMorning,
    });
    await store.getState().bootstrap();

    const noSnapUndo = await store.getState().undoLastSnapshot();
    expect(noSnapUndo).toBe(false);

    await store.getState().upsertCourse(makeAssignment(3, 7, '晚自习数学'));
    await store.getState().upsertCourse(makeAssignment(3, 8, '晚自习英语'));

    const defaultBlocks = store.getState().blocksByTemplateId['tpl_default_weekday'];
    const wedSixSlots = defaultBlocks.filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
    );
    await store.getState().updateBlocksWithScope(3, wedSixSlots, 'day_only', 'shrink_wed');
    await store.getState().upsertCourse(makeAssignment(2, 2, '临时插入课程'));

    expect(store.getState().templates).toHaveLength(2);
    expect(store.getState().overflowWarnings).toHaveLength(2);

    const restored = await store.getState().undoLastSnapshot();
    expect(restored).toBe(true);

    const afterUndo = store.getState();
    expect(afterUndo.templates).toHaveLength(1);
    expect(afterUndo.weekdayMap[3]).toBe('tpl_default_weekday');
    expect(afterUndo.overflowWarnings).toEqual([]);
    expect(afterUndo.assignments.some((a) => a.dayOfWeek === 2 && a.slotIndex === 2)).toBe(false);
    expect(afterUndo.assignments.some((a) => a.dayOfWeek === 3 && a.slotIndex === 7)).toBe(true);

    const rebuiltBatch = syncedBatches[syncedBatches.length - 1];
    const wedSlot7 = rebuiltBatch.find(
      (e) => e.dateStr === '2026-12-16' && e.blockId === 'blk_slot_7' && e.edge === 'start',
    );
    expect(wedSlot7?.title).toBe('第7节上课：晚自习数学');
  });

  it('checkInCurrentClass() and recordClassCompletion() update recentLogs and 7-day weeklyStats', async () => {
    let currentNow = new Date(2026, 11, 16, 8, 30, 0, 0); // Wed 2026-12-16 08:30
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => currentNow,
    });

    // Insert an old log outside the 7-day window [2026-12-10, 2026-12-16]
    await attendanceRepo.recordCompletion({
      id: 'att_old_out_of_range',
      dateStr: '2026-12-09',
      dayOfWeek: 3,
      slotIndex: 1,
      subject: '上周旧课',
      completionStatus: 'missed',
      note: null,
      createdAt: new Date(2026, 11, 9, 9, 20, 0, 0).getTime(),
    });

    await store.getState().bootstrap();
    expect(store.getState().recentLogs).toEqual([]);
    expect(store.getState().weeklyStats.totalLogged).toBe(0);

    const checkInLog = await store.getState().checkInCurrentClass({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 1,
      subject: '高等数学',
      checkedInAt: currentNow.getTime(),
      lateMinutes: 0,
    });
    expect(checkInLog.lateMinutes).toBe(0);
    expect(store.getState().recentLogs).toHaveLength(1);
    expect(store.getState().weeklyStats).toMatchObject({
      totalLogged: 1,
      onTimeCount: 1,
      onTimeRate: 1,
    });

    currentNow = new Date(2026, 11, 16, 9, 21, 0, 0);
    const completionLog = await store.getState().recordClassCompletion({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 1,
      subject: '高等数学',
      completionStatus: 'completed',
      note: '完成极限专题10题',
    });
    expect(completionLog.id).toBe(checkInLog.id);
    expect(completionLog.checkedInAt).toBe(new Date(2026, 11, 16, 8, 30, 0, 0).getTime());
    expect(completionLog.completionStatus).toBe('completed');
    expect(completionLog.note).toBe('完成极限专题10题');

    // Second slot: late check-in and partial completion
    await store.getState().checkInCurrentClass({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 2,
      subject: '英语阅读',
      checkedInAt: new Date(2026, 11, 16, 9, 36, 0, 0).getTime(),
      lateMinutes: 6,
    });
    await store.getState().recordClassCompletion({
      dateStr: '2026-12-16',
      dayOfWeek: 3,
      slotIndex: 2,
      subject: '英语阅读',
      completionStatus: 'partial',
      note: '还差1篇精读',
    });

    const finalState = store.getState();
    expect(finalState.recentLogs).toHaveLength(2);
    expect(finalState.weeklyStats).toEqual({
      totalLogged: 2,
      completedCount: 1,
      partialCount: 1,
      missedCount: 0,
      onTimeCount: 1,
      completionRate: 0.5,
      onTimeRate: 0.5,
    });

    await store.getState().setBackendUrl('http://192.168.1.50:8000');
    expect(store.getState().backendUrl).toBe('http://192.168.1.50:8000');
  });

  it('Important #3: persists mutedDateStr and backendUrl in app_preferences across fresh store bootstrap and clears stale muted date', async () => {
    const dec14Morning = new Date(2026, 11, 14, 6, 30, 0, 0);
    const store1 = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      now: () => dec14Morning,
    });
    await store1.getState().bootstrap();

    await store1.getState().toggleMuteToday();
    await store1.getState().setBackendUrl('http://192.168.10.22:8000');
    expect(store1.getState().mutedDateStr).toBe('2026-12-14');
    expect(store1.getState().backendUrl).toBe('http://192.168.10.22:8000');

    // Fresh store instance on the same day restores mutedDateStr + backendUrl and omits today's bells
    const store2Batches: BellEvent[][] = [];
    const store2 = createAppStore({
      scheduleRepo: new ScheduleRepository(db),
      attendanceRepo: new AttendanceRepository(db),
      syncBells: async (events) => {
        store2Batches.push(events);
        return { cancelledCount: 0, scheduledCount: events.length };
      },
      now: () => new Date(2026, 11, 14, 8, 0, 0, 0),
    });
    await store2.getState().bootstrap();

    expect(store2.getState().mutedDateStr).toBe('2026-12-14');
    expect(store2.getState().backendUrl).toBe('http://192.168.10.22:8000');
    expect(store2Batches[0].some((e) => e.dateStr === '2026-12-14')).toBe(false);
    expect(store2Batches[0].some((e) => e.dateStr === '2026-12-15')).toBe(true);

    // Next calendar day: stale muted_date_str ('2026-12-14') is normalized to null and cleared
    const store3Batches: BellEvent[][] = [];
    const store3 = createAppStore({
      scheduleRepo: new ScheduleRepository(db),
      attendanceRepo: new AttendanceRepository(db),
      syncBells: async (events) => {
        store3Batches.push(events);
        return { cancelledCount: 0, scheduledCount: events.length };
      },
      now: () => new Date(2026, 11, 15, 6, 30, 0, 0),
    });
    await store3.getState().bootstrap();

    expect(store3.getState().mutedDateStr).toBeNull();
    expect(store3.getState().backendUrl).toBe('http://192.168.10.22:8000');
    expect(await scheduleRepo.getPreference('muted_date_str')).toBeNull();
    expect(store3Batches[0].some((e) => e.dateStr === '2026-12-15')).toBe(true);
    expect(DEFAULT_BACKEND_URL).toBe('http://10.0.2.2:8000');
  });

  it('Critical #1: store mutations succeed and surface usedInexactFallback when Android 14+ exact alarm is denied', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0);
    const activeTriggers = new Set<string>();
    const restrictedNotifee: NotifeeLike = {
      async createChannel(ch) {
        return ch.id;
      },
      async getTriggerNotificationIds() {
        return Array.from(activeTriggers);
      },
      async cancelTriggerNotifications(ids) {
        for (const id of ids ?? Array.from(activeTriggers)) {
          activeTriggers.delete(id);
        }
      },
      async createTriggerNotification(notification, trigger) {
        if (trigger.alarmManager) {
          throw new Error('SecurityException: SCHEDULE_EXACT_ALARM denied');
        }
        const id = notification.id ?? 'auto';
        activeTriggers.add(id);
        return id;
      },
    };

    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: (events) => syncBellQueue(events, restrictedNotifee, { now: () => fixedNow.getTime() }),
      now: () => fixedNow,
    });

    await store.getState().bootstrap();
    expect(store.getState().initialized).toBe(true);
    expect(store.getState().usedInexactFallback).toBe(true);
    expect(store.getState().upcomingBells.length).toBeGreaterThan(0);

    await store.getState().upsertCourse(makeAssignment(1, 1, '高等数学'));
    expect(store.getState().usedInexactFallback).toBe(true);

    const blocks = store.getState().blocksByTemplateId['tpl_default_weekday'].filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
    );
    await store.getState().updateBlocksWithScope(1, blocks, 'day_only', 'test_fallback');
    expect(store.getState().usedInexactFallback).toBe(true);

    await store.getState().toggleMuteToday();
    expect(store.getState().mutedDateStr).toBe('2026-12-14');
    expect(store.getState().usedInexactFallback).toBe(true);

    const undone = await store.getState().undoLastSnapshot();
    expect(undone).toBe(true);
    expect(store.getState().usedInexactFallback).toBe(true);
  });
});

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { initDatabase, SqlBindValue, SqliteLike, SqliteRunResult } from '../../src/data/database';
import { ScheduleRepository } from '../../src/data/scheduleRepository';
import { AttendanceRepository } from '../../src/data/attendanceRepository';
import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import { TimeBlock, WeeklyAssignment } from '../../src/domain/types';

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

describe('SQLite Repositories (ScheduleRepository & AttendanceRepository)', () => {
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

  it('Test 1 (seedIfEmpty): initializes all 7 tables (6 Spec Section 7.1 + app_preferences), enables foreign keys, and seeds idempotently', async () => {
    const fkRow = await db.getFirstAsync<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(fkRow?.foreign_keys).toBe(1);

    const tables = await db.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
    );
    expect(tables.map((t) => t.name)).toEqual([
      'app_preferences',
      'attendance_logs',
      'schedule_snapshots',
      'schedule_templates',
      'time_blocks',
      'weekday_template_map',
      'weekly_assignments',
    ]);

    expect(await scheduleRepo.getPreference('missing_key')).toBeNull();
    await scheduleRepo.setPreference('backend_url', 'http://192.168.1.99:8000');
    expect(await scheduleRepo.getPreference('backend_url')).toBe('http://192.168.1.99:8000');
    await scheduleRepo.setPreference('backend_url', 'http://192.168.1.100:8000');
    expect(await scheduleRepo.getPreference('backend_url')).toBe('http://192.168.1.100:8000');
    await scheduleRepo.setPreference('backend_url', null);
    expect(await scheduleRepo.getPreference('backend_url')).toBeNull();

    const firstSeed = await scheduleRepo.seedIfEmpty(1700000000000);
    expect(firstSeed).toBe(true);

    const stateAfterFirst = await scheduleRepo.getFullState();
    expect(stateAfterFirst.templates).toHaveLength(1);
    expect(stateAfterFirst.templates[0]).toMatchObject({
      id: 'tpl_default_weekday',
      defaultClassMin: 50,
      defaultBreakMin: 10,
      isDefault: true,
      updatedAt: 1700000000000,
    });
    expect(stateAfterFirst.blocksByTemplateId['tpl_default_weekday']).toHaveLength(14);
    expect(stateAfterFirst.weekdayMap).toEqual({
      1: 'tpl_default_weekday',
      2: 'tpl_default_weekday',
      3: 'tpl_default_weekday',
      4: 'tpl_default_weekday',
      5: 'tpl_default_weekday',
      6: 'tpl_default_weekday',
      7: 'tpl_default_weekday',
    });

    const secondSeed = await scheduleRepo.seedIfEmpty(1700099999999);
    expect(secondSeed).toBe(false);

    const stateAfterSecond = await scheduleRepo.getFullState();
    expect(stateAfterSecond.templates).toHaveLength(1);
    expect(stateAfterSecond.templates[0].updatedAt).toBe(1700000000000);
    expect(stateAfterSecond.blocksByTemplateId['tpl_default_weekday']).toHaveLength(14);
  });

  it('Test 2 (Review Focus #3): day_only clones Wednesday template, leaves other days intact, and preserves slot 7..8 overflow assignments', async () => {
    await scheduleRepo.seedIfEmpty(1700000000000);

    for (let slot = 1; slot <= 8; slot += 1) {
      await scheduleRepo.upsertAssignment(makeAssignment(1, slot, `周一课程${slot}`));
      await scheduleRepo.upsertAssignment(makeAssignment(3, slot, `周三课程${slot}`));
    }

    const beforeState = await scheduleRepo.getFullState();
    const defaultBlocks = beforeState.blocksByTemplateId['tpl_default_weekday'];
    const wedBlocksWith6Slots: TimeBlock[] = defaultBlocks.filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
    );

    const result = await scheduleRepo.saveBlocksWithScope(
      3,
      wedBlocksWith6Slots,
      'day_only',
      'wed_6_slots_only',
      1700000100000,
    );

    expect(result.templateId).not.toBe('tpl_default_weekday');
    expect(result.overflowAssignments.map((a) => a.slotIndex)).toEqual([7, 8]);
    expect(result.overflowAssignments.every((a) => a.dayOfWeek === 3)).toBe(true);

    const afterState = await scheduleRepo.getFullState();
    expect(afterState.templates).toHaveLength(2);
    const clonedTemplate = afterState.templates.find((t) => t.id === result.templateId);
    expect(clonedTemplate).toMatchObject({
      id: result.templateId,
      name: '周三自定义',
      isDefault: false,
      defaultClassMin: 50,
      defaultBreakMin: 10,
      updatedAt: 1700000100000,
    });

    // Only Wednesday points to the cloned template; Mon/Tue/Thu/Fri/Sat/Sun stay on original
    expect(afterState.weekdayMap[3]).toBe(result.templateId);
    for (const otherDay of [1, 2, 4, 5, 6, 7]) {
      expect(afterState.weekdayMap[otherDay]).toBe('tpl_default_weekday');
    }

    // Original 8-slot template untouched; cloned template has 6 class slots with distinct IDs
    const origSlots = afterState.blocksByTemplateId['tpl_default_weekday'].filter(
      (b) => b.blockType === 'class_slot',
    );
    const wedSlots = afterState.blocksByTemplateId[result.templateId].filter(
      (b) => b.blockType === 'class_slot',
    );
    expect(origSlots).toHaveLength(8);
    expect(wedSlots.map((b) => b.slotIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(wedSlots.every((b) => b.templateId === result.templateId)).toBe(true);

    // Crucial: Wednesday slots 7..8 are preserved in weekly_assignments (NOT cascade-deleted)
    const wedAssignments = afterState.assignments
      .filter((a) => a.dayOfWeek === 3)
      .sort((a, b) => a.slotIndex - b.slotIndex);
    expect(wedAssignments.map((a) => a.slotIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // Pre-mutation snapshot was persisted
    expect(afterState.snapshots).toHaveLength(1);
    expect(afterState.snapshots[0].reason).toBe('wed_6_slots_only');

    // Invalid blocks throw BEFORE touching DB
    const overlapping: TimeBlock[] = [
      { ...wedBlocksWith6Slots[0], startMin: 420, endMin: 480 },
      { ...wedBlocksWith6Slots[1], startMin: 450, endMin: 490 },
    ];
    await expect(
      scheduleRepo.saveBlocksWithScope(3, overlapping, 'day_only', 'should_not_save', 1700000150000),
    ).rejects.toThrow(/OVERLAP/);
    const afterInvalid = await scheduleRepo.getFullState();
    expect(afterInvalid.snapshots).toHaveLength(1);
    expect(afterInvalid.blocksByTemplateId[result.templateId]).toHaveLength(wedBlocksWith6Slots.length);

    // Second day_only edit on Wednesday (now unshared) updates in place without creating a 3rd template
    const wedBlocks5Slots = afterInvalid.blocksByTemplateId[result.templateId].filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 5),
    );
    const secondWedEdit = await scheduleRepo.saveBlocksWithScope(
      3,
      wedBlocks5Slots,
      'day_only',
      undefined,
      1700000160000,
    );
    expect(secondWedEdit.templateId).toBe(result.templateId);
    expect(secondWedEdit.overflowAssignments.map((a) => a.slotIndex)).toEqual([6, 7, 8]);

    // Editing Monday with 'template' scope updates shared default template without touching Wednesday
    const monBlocks7Slots = defaultBlocks.filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 7),
    );
    const monSharedResult = await scheduleRepo.saveBlocksWithScope(
      1,
      monBlocks7Slots,
      'template',
      undefined,
      1700000170000,
    );
    expect(monSharedResult.templateId).toBe('tpl_default_weekday');
    expect(monSharedResult.overflowAssignments.map((a) => [a.dayOfWeek, a.slotIndex])).toEqual([
      [1, 8],
    ]);

    const afterMonEdit = await scheduleRepo.getFullState();
    expect(afterMonEdit.templates).toHaveLength(2);
    expect(
      afterMonEdit.blocksByTemplateId[result.templateId].filter((b) => b.blockType === 'class_slot'),
    ).toHaveLength(5);

    // Mid-transaction DB failure rolls back snapshot, cloned template, and weekday binding atomically
    const failingProxyDb: SqliteLike = {
      execAsync: (source) => db.execAsync(source),
      runAsync: async (source: string, params?: SqlBindValue[]) => {
        if (source.includes('INSERT INTO time_blocks')) {
          throw new Error('Simulated disk write error');
        }
        return params !== undefined ? db.runAsync(source, params) : db.runAsync(source);
      },
      getAllAsync: <T>(source: string, params?: SqlBindValue[]) =>
        params !== undefined ? db.getAllAsync<T>(source, params) : db.getAllAsync<T>(source),
      getFirstAsync: <T>(source: string, params?: SqlBindValue[]) =>
        params !== undefined ? db.getFirstAsync<T>(source, params) : db.getFirstAsync<T>(source),
      withTransactionAsync: (task) => db.withTransactionAsync(task),
    };
    const failingRepo = new ScheduleRepository(failingProxyDb);
    await expect(
      failingRepo.saveBlocksWithScope(2, wedBlocksWith6Slots, 'day_only', 'rolled_back_snap', 1700000180000),
    ).rejects.toThrow('Simulated disk write error');

    const afterRollback = await scheduleRepo.getFullState();
    expect(afterRollback.templates).toHaveLength(2);
    expect(afterRollback.weekdayMap[2]).toBe('tpl_default_weekday');
    expect(afterRollback.snapshots.some((s) => s.reason === 'rolled_back_snap')).toBe(false);

    // Regression (Fix 1): overwriting an unshared cloned day with blocks copied from another template re-scopes IDs cleanly
    const freshDefaultBlocks = createDefaultScheduleBundle(0).blocks;
    const resetWed = await scheduleRepo.saveBlocksWithScope(
      3,
      freshDefaultBlocks,
      'day_only',
      undefined,
      1700000185000,
    );
    expect(resetWed.templateId).toBe(result.templateId);
    expect(resetWed.overflowAssignments).toEqual([]);
    const afterResetWed = await scheduleRepo.getFullState();
    const resetWedBlocks = afterResetWed.blocksByTemplateId[result.templateId];
    expect(resetWedBlocks).toHaveLength(14);
    expect(resetWedBlocks.every((b) => b.id.startsWith(`${result.templateId}:`))).toBe(true);
    expect(afterResetWed.blocksByTemplateId['tpl_default_weekday']).toHaveLength(13);

    // Copying from Wednesday's cloned template to a newly cloned Tuesday strips Wednesday's prefix instead of stacking prefixes
    const tueFromWed = await scheduleRepo.saveBlocksWithScope(
      2,
      resetWedBlocks,
      'day_only',
      undefined,
      1700000190000,
    );
    const afterTueCopy = await scheduleRepo.getFullState();
    const tueBlocks = afterTueCopy.blocksByTemplateId[tueFromWed.templateId];
    expect(tueBlocks.every((b) => b.id.startsWith(`${tueFromWed.templateId}:`) && !b.id.includes(result.templateId))).toBe(true);
  });

  it('Test 3 (Review Focus #5): saveSnapshot and restoreSnapshot atomically restore templates, blocks, weekdayMap, and assignments', async () => {
    await scheduleRepo.seedIfEmpty(1700000000000);
    await scheduleRepo.upsertAssignment(makeAssignment(1, 1, '高等数学'));
    await scheduleRepo.upsertAssignment(makeAssignment(3, 7, '英语作文'));

    const baseline = await scheduleRepo.getFullState();
    const snapshot = await scheduleRepo.saveSnapshot('before_experiment', 1700000200000);
    expect(snapshot.reason).toBe('before_experiment');

    const wedBlocks6 = baseline.blocksByTemplateId['tpl_default_weekday'].filter(
      (b) => b.blockType !== 'class_slot' || (b.slotIndex !== null && b.slotIndex <= 6),
    );
    await scheduleRepo.saveBlocksWithScope(3, wedBlocks6, 'day_only', 'nested_edit', 1700000210000);
    await scheduleRepo.upsertAssignment(makeAssignment(2, 3, '离散数学'));
    await scheduleRepo.deleteAssignment(1, 1);

    const mutated = await scheduleRepo.getFullState();
    expect(mutated.templates).toHaveLength(2);
    expect(mutated.weekdayMap[3]).not.toBe('tpl_default_weekday');
    expect(mutated.assignments.some((a) => a.dayOfWeek === 1 && a.slotIndex === 1)).toBe(false);
    expect(mutated.assignments.some((a) => a.dayOfWeek === 2 && a.slotIndex === 3)).toBe(true);

    await scheduleRepo.restoreSnapshot(snapshot.id);

    const restored = await scheduleRepo.getFullState();
    expect(restored.templates).toEqual(baseline.templates);
    expect(restored.blocksByTemplateId).toEqual(baseline.blocksByTemplateId);
    expect(restored.weekdayMap).toEqual(baseline.weekdayMap);
    expect(restored.assignments).toEqual(baseline.assignments);
    // Snapshot history remains intact after restore
    const listedSnapshots = await scheduleRepo.listSnapshots();
    expect(listedSnapshots.map((s) => s.id)).toContain(snapshot.id);

    await expect(scheduleRepo.restoreSnapshot('missing_snapshot')).rejects.toThrow(/not found/i);

    // Transactional AI Diff apply gate creates snapshot and writes atomically
    const nextState = {
      templates: restored.templates,
      blocksByTemplateId: restored.blocksByTemplateId,
      weekdayMap: restored.weekdayMap,
      assignments: [...restored.assignments, makeAssignment(5, 2, '计算机网络')],
    };
    const aiSnap = await scheduleRepo.applyFullStateAtomically(
      nextState,
      'ai_diff_apply',
      1700000300000,
    );
    expect(aiSnap.reason).toBe('ai_diff_apply');
    const afterAiApply = await scheduleRepo.getFullState();
    expect(afterAiApply.assignments.some((a) => a.dayOfWeek === 5 && a.slotIndex === 2)).toBe(true);

    // Rollback on invalid blocks inside applyFullStateAtomically
    await expect(
      scheduleRepo.applyFullStateAtomically(
        {
          ...nextState,
          blocksByTemplateId: {
            tpl_default_weekday: [{ ...restored.blocksByTemplateId['tpl_default_weekday'][0], startMin: 900, endMin: 800 }],
          },
        },
        'invalid_ai_apply',
        1700000310000,
      ),
    ).rejects.toThrow(/INVALID_RANGE/);
    const afterFailedApply = await scheduleRepo.getFullState();
    expect(afterFailedApply.snapshots.some((s) => s.reason === 'invalid_ai_apply')).toBe(false);

    // Regression (Fix 2): assignment.id reuse across different slots raises explicit error without deleting other slots
    const reusedId = afterFailedApply.assignments.find(
      (a) => a.dayOfWeek === 1 && a.slotIndex === 1,
    )!.id;
    // Empty target slot with reused id
    await expect(
      scheduleRepo.upsertAssignment({
        ...makeAssignment(4, 2, '概率论'),
        id: reusedId,
      }),
    ).rejects.toThrow(/Duplicate assignment id/i);
    // Occupied target slot with reused id
    await expect(
      scheduleRepo.upsertAssignment({
        ...makeAssignment(5, 2, '编译原理'),
        id: reusedId,
      }),
    ).rejects.toThrow(/Duplicate assignment id/i);

    // Updating the same (dayOfWeek, slotIndex) with either same id or a new id succeeds cleanly
    await scheduleRepo.upsertAssignment({
      ...makeAssignment(1, 1, '高等数学（进阶）'),
      id: reusedId,
    });
    await scheduleRepo.upsertAssignment({
      ...makeAssignment(1, 1, '高等数学（冲刺）'),
      id: 'new_id_same_slot',
    });

    const afterUpsertChecks = await scheduleRepo.getFullState();
    const monSlot1 = afterUpsertChecks.assignments.find(
      (a) => a.dayOfWeek === 1 && a.slotIndex === 1,
    );
    const friSlot2 = afterUpsertChecks.assignments.find(
      (a) => a.dayOfWeek === 5 && a.slotIndex === 2,
    );
    expect(monSlot1).toMatchObject({ id: reusedId, subject: '高等数学（冲刺）' });
    expect(friSlot2?.subject).toBe('计算机网络');
    expect(afterUpsertChecks.assignments.some((a) => a.dayOfWeek === 4 && a.slotIndex === 2)).toBe(
      false,
    );

    // applyFullStateAtomically rejects duplicate assignment.id in state payload
    await expect(
      scheduleRepo.applyFullStateAtomically(
        {
          ...nextState,
          assignments: [
            makeAssignment(1, 1, '科目A'),
            { ...makeAssignment(6, 1, '科目B'), id: 'asg_d1_s1' },
          ],
        },
        'dup_assignment_id',
        1700000320000,
      ),
    ).rejects.toThrow(/Duplicate assignment id/i);
  });

  it('Test 4 (AttendanceRepository): recordCheckIn, recordCompletion, getLogsInRange, and getWeeklyStats', async () => {
    const emptyStats = await attendanceRepo.getWeeklyStats('2026-12-07', '2026-12-13');
    expect(emptyStats).toEqual({
      totalLogged: 0,
      completedCount: 0,
      partialCount: 0,
      missedCount: 0,
      onTimeCount: 0,
      completionRate: 0,
      onTimeRate: 0,
    });

    // Slot 1: on-time check-in + completed
    await attendanceRepo.recordCheckIn({
      id: 'att_1',
      dateStr: '2026-12-07',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '高等数学',
      checkedInAt: 1765067400000,
      lateMinutes: 0,
      createdAt: 1765067400000,
    });
    const completedLog = await attendanceRepo.recordCompletion({
      id: 'att_1_comp',
      dateStr: '2026-12-07',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '高等数学',
      completionStatus: 'completed',
      note: '完成极限习题',
    });
    expect(completedLog.id).toBe('att_1');
    expect(completedLog.checkedInAt).toBe(1765067400000);
    expect(completedLog.lateMinutes).toBe(0);
    expect(completedLog.completionStatus).toBe('completed');

    // Slot 2: late check-in + completed
    await attendanceRepo.recordCheckIn({
      id: 'att_2',
      dateStr: '2026-12-07',
      dayOfWeek: 1,
      slotIndex: 2,
      subject: '英语阅读',
      checkedInAt: 1765071480000,
      lateMinutes: 8,
    });
    await attendanceRepo.recordCompletion({
      id: 'att_2_comp',
      dateStr: '2026-12-07',
      dayOfWeek: 1,
      slotIndex: 2,
      subject: '英语阅读',
      completionStatus: 'completed',
      note: null,
    });

    // Slot 3: on-time check-in + partial
    await attendanceRepo.recordCheckIn({
      id: 'att_3',
      dateStr: '2026-12-08',
      dayOfWeek: 2,
      slotIndex: 1,
      subject: '线性代数',
      checkedInAt: 1765153800000,
      lateMinutes: 0,
    });
    await attendanceRepo.recordCompletion({
      id: 'att_3_comp',
      dateStr: '2026-12-08',
      dayOfWeek: 2,
      slotIndex: 1,
      subject: '线性代数',
      completionStatus: 'partial',
      note: '剩余2道证明题',
    });

    // Slot 4: missed directly (no check-in)
    await attendanceRepo.recordCompletion({
      id: 'att_4',
      dateStr: '2026-12-09',
      dayOfWeek: 3,
      slotIndex: 4,
      subject: '操作系统',
      completionStatus: 'missed',
      note: '午休超时',
      createdAt: 1765260000000,
    });

    // Out of range log (next week)
    await attendanceRepo.recordCompletion({
      id: 'att_out',
      dateStr: '2026-12-14',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '高等数学',
      completionStatus: 'completed',
      note: null,
      checkedInAt: 1765672200000,
      lateMinutes: 0,
      createdAt: 1765672200000,
    });

    const inRange = await attendanceRepo.getLogsInRange('2026-12-07', '2026-12-13');
    expect(inRange).toHaveLength(4);
    expect(inRange.map((l) => l.id)).toEqual(['att_1', 'att_2', 'att_3', 'att_4']);

    const stats = await attendanceRepo.getWeeklyStats('2026-12-07', '2026-12-13');
    expect(stats).toEqual({
      totalLogged: 4,
      completedCount: 2,
      partialCount: 1,
      missedCount: 1,
      onTimeCount: 2,
      completionRate: 0.5,
      onTimeRate: 0.5,
    });
  });
});

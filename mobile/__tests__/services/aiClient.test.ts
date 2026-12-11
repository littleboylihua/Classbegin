import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { AttendanceRepository } from '../../src/data/attendanceRepository';
import { initDatabase, SqlBindValue, SqliteLike, SqliteRunResult } from '../../src/data/database';
import { ScheduleRepository, ScheduleSnapshotPayload } from '../../src/data/scheduleRepository';
import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import { AttendanceLog, BellEvent, TimeBlock } from '../../src/domain/types';
import {
  buildMultipartFormBody,
  createSseEventParser,
  createUtf8StreamDecoder,
  deserializePlanProposalFromBackend,
  deserializeScheduleStateFromBackend,
  fetchSyllabus,
  fetchWeeklyReflection,
  parseSseChunks,
  PlannerStreamEvent,
  ChatEditStreamEvent,
  probeHealth,
  SchedulePlanProposal,
  serializeAttendanceLogsToBackend,
  serializeScheduleStateToBackend,
  streamChatEdit,
  streamGenerateSchedule,
  updateSyllabusItemStatus,
  uploadSyllabusText,
} from '../../src/services/aiClient';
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
          // Ignore implicit SQLite rollback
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

function buildSampleScheduleState(): ScheduleSnapshotPayload {
  const bundle = createDefaultScheduleBundle(1700000000000);
  return {
    templates: [bundle.template],
    blocksByTemplateId: {
      [bundle.template.id]: bundle.blocks,
    },
    weekdayMap: bundle.weekdayMap,
    assignments: [
      {
        id: 'asg_mon_1',
        dayOfWeek: 1,
        slotIndex: 1,
        subject: '高等数学',
        taskDetail: '第1章极限例题',
        syllabusItemId: 'syl_math_1',
        sourceRef: '第1章 1.1节',
        colorHex: '#2563EB',
      },
    ],
  };
}

function makeReadableSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
      } else {
        controller.close();
      }
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    body: stream,
    async text() {
      return chunks.join('');
    },
    async json() {
      return JSON.parse(chunks.join(''));
    },
  } as unknown as Response;
}

describe('aiClient SSE parser, DTO serializers, and HTTP endpoints', () => {
  it('parses SSE events split across arbitrary partial chunks, CRLF, comments, and multi-line data', () => {
    const events: Array<{ event: string; data: string }> = [];
    const parser = createSseEventParser((event, data) => {
      events.push({ event, data });
    });

    parser.feed('\uFEFF: keepalive\r\n');
    parser.feed('ev');
    parser.feed('ent: stage\r');
    parser.feed('\n');
    parser.feed('da');
    parser.feed('ta: {"event":"stage","stage":"plan"}\r\n\r\n');

    parser.feed('event: proposal\r\ndata: {"line":1,\n');
    parser.feed('data: "ok":true}\n\n');
    parser.finish();

    expect(events).toEqual([
      { event: 'stage', data: '{"event":"stage","stage":"plan"}' },
      { event: 'proposal', data: '{"line":1,\n"ok":true}' },
    ]);

    const parsedViaHelper = parseSseChunks([
      'event: tool_call\ndata: {"tool_name":"assign_course"}\n\n',
      'event: message\ndata: {"content":"已排好"}\n\n',
    ]);
    expect(parsedViaHelper).toHaveLength(2);
    expect(parsedViaHelper[0].event).toBe('tool_call');
    expect(parsedViaHelper[1].event).toBe('message');
  });

  it('round-trips ScheduleState camelCase <-> snake_case DTOs and attendance logs verbatim', () => {
    const state = buildSampleScheduleState();
    const backendDto = serializeScheduleStateToBackend(state);

    expect(backendDto.templates[0]).toEqual({
      id: 'tpl_default_weekday',
      name: '默认工作日作息',
      default_class_min: 50,
      default_break_min: 10,
      is_default: true,
      updated_at: 1700000000000,
    });
    expect(backendDto.weekday_map['1']).toBe('tpl_default_weekday');
    expect(backendDto.blocks_by_template_id['tpl_default_weekday'][0]).toMatchObject({
      template_id: 'tpl_default_weekday',
      section_group: 'wakeup',
      block_type: 'routine',
      slot_index: null,
      start_min: 420,
      end_min: 435,
      start_bell_sound: 'prep_bell',
      end_bell_sound: null,
    });
    expect(backendDto.assignments[0]).toEqual({
      id: 'asg_mon_1',
      day_of_week: 1,
      slot_index: 1,
      subject: '高等数学',
      task_detail: '第1章极限例题',
      syllabus_item_id: 'syl_math_1',
      source_ref: '第1章 1.1节',
      color_hex: '#2563EB',
    });

    const roundTripped = deserializeScheduleStateFromBackend(backendDto);
    expect(roundTripped).toEqual(state);

    const logs: AttendanceLog[] = [
      {
        id: 'att_1',
        dateStr: '2026-12-14',
        dayOfWeek: 1,
        slotIndex: 1,
        subject: '高等数学',
        checkedInAt: 1700000010000,
        lateMinutes: 0,
        completionStatus: 'completed',
        note: '全部完成',
        createdAt: 1700000020000,
      },
    ];
    expect(serializeAttendanceLogsToBackend(logs)).toEqual([
      {
        id: 'att_1',
        date_str: '2026-12-14',
        day_of_week: 1,
        slot_index: 1,
        subject: '高等数学',
        checked_in_at: 1700000010000,
        late_minutes: 0,
        completion_status: 'completed',
        note: '全部完成',
        created_at: 1700000020000,
      },
    ]);
  });

  it('probeHealth handles online, HTTP error, timeout, and network rejection gracefully', async () => {
    const okResult = await probeHealth('http://10.0.2.2:8000/', {
      fetchImpl: async (url) => {
        expect(url).toBe('http://10.0.2.2:8000/api/v1/health');
        return {
          ok: true,
          status: 200,
          async json() {
            return { status: 'ok', model: 'gpt-4o-mini' };
          },
        } as unknown as Response;
      },
    });
    expect(okResult).toEqual({ online: true, model: 'gpt-4o-mini' });

    const errorStatusResult = await probeHealth('http://10.0.2.2:8000', {
      fetchImpl: async () => ({ ok: false, status: 503 } as unknown as Response),
    });
    expect(errorStatusResult).toEqual({ online: false, model: null });

    const rejectedResult = await probeHealth('http://10.0.2.2:8000', {
      fetchImpl: async () => {
        throw new Error('Network request failed');
      },
    });
    expect(rejectedResult).toEqual({ online: false, model: null });

    const timeoutResult = await probeHealth('http://10.0.2.2:8000', {
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        }),
    });
    expect(timeoutResult).toEqual({ online: false, model: null });
  });

  it('streamGenerateSchedule parses chunked SSE events including proposal and supports React Native text() fallback', async () => {
    const state = buildSampleScheduleState();
    const backendState = serializeScheduleStateToBackend(state);
    const proposalPayload = {
      proposal_id: 'prop_abc123',
      summary: '在周二第2节安排英语阅读',
      reasoning: '利用上午精力充沛时段学习英语阅读',
      diff_ops: [
        {
          op: 'assign_course',
          description: '周二第2节安排英语阅读',
          day_of_week: 2,
          slot_index: 2,
          before: null,
          after: { subject: '英语阅读' },
        },
      ],
      proposed_state: {
        ...backendState,
        assignments: [
          ...backendState.assignments,
          {
            id: 'asg_tue_2',
            day_of_week: 2,
            slot_index: 2,
            subject: '英语阅读',
            task_detail: 'Unit 1 精读',
            syllabus_item_id: 'syl_eng_1',
            source_ref: 'Unit 1',
            color_hex: '#0F766E',
          },
        ],
      },
      referenced_syllabus_item_ids: ['syl_eng_1'],
      repair_attempts: 1,
    };

    const sseStage = JSON.stringify({
      event: 'stage',
      stage: 'plan',
      repair_attempts: 0,
      violations: [],
      proposal: null,
      message: '已生成初始排课方案',
    });
    const sseProposal = JSON.stringify({
      event: 'proposal',
      stage: 'completed',
      repair_attempts: 1,
      violations: [],
      proposal: proposalPayload,
      message: '排课方案已通过全部确定性校验',
    });

    const fullSse = `event: stage\ndata: ${sseStage}\n\nevent: proposal\ndata: ${sseProposal}\n\n`;
    const splitChunks = [
      fullSse.slice(0, 25),
      fullSse.slice(25, 110),
      fullSse.slice(110),
    ];

    const streamedEvents: PlannerStreamEvent[] = [];
    const result = await streamGenerateSchedule(
      'http://127.0.0.1:8000',
      { state, goal: '安排本周英语学习' },
      (ev) => streamedEvents.push(ev),
      { fetchImpl: async () => makeReadableSseResponse(splitChunks) },
    );

    expect(streamedEvents).toHaveLength(2);
    expect(streamedEvents[0].event).toBe('stage');
    expect(streamedEvents[1].event).toBe('proposal');
    expect(result).not.toBeNull();
    expect(result?.proposalId).toBe('prop_abc123');
    expect(result?.repairAttempts).toBe(1);
    expect(result?.diffOps[0].dayOfWeek).toBe(2);
    expect(result?.proposedState.assignments).toHaveLength(2);

    // React Native fallback: response.body without getReader -> uses response.text()
    const rnEvents: PlannerStreamEvent[] = [];
    const rnResult = await streamGenerateSchedule(
      'http://127.0.0.1:8000',
      { state, goal: 'RN fallback' },
      (ev) => rnEvents.push(ev),
      {
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            body: undefined,
            async text() {
              return fullSse;
            },
          }) as unknown as Response,
      },
    );
    expect(rnEvents).toHaveLength(2);
    expect(rnResult?.proposalId).toBe('prop_abc123');
  });

  it('streamChatEdit, syllabus endpoints, and weekly reflection map contracts accurately', async () => {
    const state = buildSampleScheduleState();
    const backendState = serializeScheduleStateToBackend(state);
    const chatSse = [
      `event: tool_call\ndata: ${JSON.stringify({
        event: 'tool_call',
        tool_call_id: 'tc_1',
        tool_name: 'assign_course',
        tool_args: { day_of_week: 3, slot_index: 1, subject: '线性代数' },
      })}\n\n`,
      `event: tool_result\ndata: ${JSON.stringify({
        event: 'tool_result',
        tool_call_id: 'tc_1',
        tool_name: 'assign_course',
        tool_result: { status: 'assigned' },
      })}\n\n`,
      `event: message\ndata: ${JSON.stringify({
        event: 'message',
        content: '已为您安排周三第1节线性代数。',
      })}\n\n`,
      `event: proposal\ndata: ${JSON.stringify({
        event: 'proposal',
        content: '已为您安排周三第1节线性代数。',
        proposal: {
          proposal_id: 'prop_chat_1',
          summary: '周三第1节安排线性代数',
          reasoning: '已为您安排周三第1节线性代数。',
          diff_ops: [],
          proposed_state: backendState,
          referenced_syllabus_item_ids: [],
          repair_attempts: 0,
        },
      })}\n\n`,
    ];

    const chatEvents: ChatEditStreamEvent[] = [];
    const chatResult = await streamChatEdit(
      'http://127.0.0.1:8000',
      { sessionId: 'sess_1', message: '周三第1节排线代', state },
      (ev) => chatEvents.push(ev),
      { fetchImpl: async () => makeReadableSseResponse(chatSse) },
    );

    expect(chatEvents.map((e) => e.event)).toEqual([
      'tool_call',
      'tool_result',
      'message',
      'proposal',
    ]);
    expect(chatResult.reply).toBe('已为您安排周三第1节线性代数。');
    expect(chatResult.proposal?.proposalId).toBe('prop_chat_1');

    // SSE error event invokes onEvent and throws descriptive error
    const errorEvents: ChatEditStreamEvent[] = [];
    await expect(
      streamChatEdit(
        'http://127.0.0.1:8000',
        { sessionId: 'sess_1', message: '无效修改', state },
        (ev) => errorEvents.push(ev),
        {
          fetchImpl: async () =>
            makeReadableSseResponse([
              `event: error\ndata: ${JSON.stringify({
                event: 'error',
                content: '修改未能通过安全校验',
                violations: [],
              })}\n\n`,
            ]),
        },
      ),
    ).rejects.toThrow('修改未能通过安全校验');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].event).toBe('error');

    // Syllabus upload + list + status patch
    const uploaded = await uploadSyllabusText(
      'http://127.0.0.1:8000',
      { filename: 'outline.md', content: '# 第一章\n微积分基础', subject: '高等数学', lessonMinutes: 50 },
      {
        fetchImpl: async (url, init) => {
          expect(url).toBe('http://127.0.0.1:8000/api/v1/syllabus/upload');
          expect(String(init?.body)).toContain('filename="outline.md"');
          expect(String(init?.body)).toContain('name="lesson_minutes"');
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                document: {
                  id: 'doc_1',
                  filename: 'outline.md',
                  subject: '高等数学',
                  page_count: 1,
                  chunk_count: 2,
                  created_at: 1700000000000,
                },
                items: [
                  {
                    id: 'syl_1',
                    document_id: 'doc_1',
                    title: '微积分基础',
                    subject: '高等数学',
                    estimated_lessons: 1,
                    source_ref: '第1章',
                    status: 'pending',
                    sort_order: 1,
                  },
                ],
                used_toc: false,
                chunk_count: 2,
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, latency_ms: 1, model: '' },
              };
            },
          } as unknown as Response;
        },
      },
    );
    expect(uploaded.document.filename).toBe('outline.md');
    expect(uploaded.items[0]).toMatchObject({
      id: 'syl_1',
      documentId: 'doc_1',
      estimatedLessons: 1,
      sourceRef: '第1章',
      status: 'pending',
    });

    const listed = await fetchSyllabus(
      'http://127.0.0.1:8000',
      { status: 'pending' },
      {
        fetchImpl: async (url) => {
          expect(url).toBe('http://127.0.0.1:8000/api/v1/syllabus?status=pending');
          return {
            ok: true,
            status: 200,
            async json() {
              return { documents: [], items: [] };
            },
          } as unknown as Response;
        },
      },
    );
    expect(listed).toEqual({ documents: [], items: [] });

    const patched = await updateSyllabusItemStatus('http://127.0.0.1:8000', 'syl_1', 'completed', {
      fetchImpl: async (url, init) => {
        expect(url).toBe('http://127.0.0.1:8000/api/v1/syllabus/syl_1');
        expect(init?.method).toBe('PATCH');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              id: 'syl_1',
              document_id: 'doc_1',
              title: '微积分基础',
              subject: '高等数学',
              estimated_lessons: 1,
              source_ref: '第1章',
              status: 'completed',
              sort_order: 1,
            };
          },
        } as unknown as Response;
      },
    });
    expect(patched.status).toBe('completed');

    const reflection = await fetchWeeklyReflection(
      'http://127.0.0.1:8000',
      { logs: [], state },
      {
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            async json() {
              return {
                low_data_mode: true,
                metrics: {
                  total_logged: 1,
                  completed_count: 1,
                  partial_count: 0,
                  missed_count: 0,
                  skipped_count: 0,
                  on_time_count: 1,
                  completion_rate: 1,
                  on_time_rate: 1,
                  by_subject: [],
                  by_slot: [],
                  worst_slot_index: 1,
                  best_slot_index: 1,
                  overload_subjects: [],
                },
                summary: '样本量较少',
                insights: ['继续保持'],
                recommended_actions: ['累计3条以上记录'],
                adjustment_proposal: null,
                completed_syllabus_candidates: [],
              };
            },
          }) as unknown as Response,
      },
    );
    expect(reflection.lowDataMode).toBe(true);
    expect(reflection.metrics.onTimeRate).toBe(1);
    expect(reflection.adjustmentProposal).toBeNull();
  });
});

describe('useAppStore AI integration (Review Focus #5a & #5b)', () => {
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

  it('Review Focus #5a (Offline fallback): probeAiHealth() sets aiOnline=false without throwing and keeps local schedule/bell actions working', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0); // Mon 2026-12-14
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      probeHealth: async () => {
        throw new Error('ECONNREFUSED: backend offline');
      },
      now: () => fixedNow,
    });

    await store.getState().bootstrap();
    expect(store.getState().aiOnline).toBe(false);
    expect(store.getState().aiModel).toBeNull();

    const online = await store.getState().probeAiHealth();
    expect(online).toBe(false);
    expect(store.getState().aiOnline).toBe(false);
    expect(store.getState().aiModel).toBeNull();

    // Local offline features remain completely unaffected
    await store.getState().upsertCourse({
      id: 'asg_offline_1',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '离线高数',
      taskDetail: '本地 SQLite 写入',
      syllabusItemId: null,
      sourceRef: null,
      colorHex: '#2563EB',
    });

    expect(store.getState().assignments).toHaveLength(1);
    expect(store.getState().assignments[0].subject).toBe('离线高数');
    const latestBells = syncedBatches[syncedBatches.length - 1];
    expect(latestBells.some((e) => e.title.includes('离线高数'))).toBe(true);
  });

  it('Review Focus #5b (Snapshot-first atomic apply + bell rebuild + Undo): validates locally, saves "AI 修改前自动备份", applies atomically, rebuilds bells, and undoLastSnapshot() restores exact pre-AI state', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0); // Mon 2026-12-14 (covers Mon 12-14 & Tue 12-15)
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      probeHealth: async () => ({ online: true, model: 'gpt-4o-mini' }),
      now: () => fixedNow,
    });

    await store.getState().bootstrap();
    await store.getState().probeAiHealth();
    expect(store.getState().aiOnline).toBe(true);
    expect(store.getState().aiModel).toBe('gpt-4o-mini');

    // Pre-AI local course
    await store.getState().upsertCourse({
      id: 'asg_pre_ai',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '原定高等数学',
      taskDetail: '极限复习',
      syllabusItemId: null,
      sourceRef: null,
      colorHex: '#2563EB',
    });

    const preStateSnapshot = await scheduleRepo.getFullState();
    expect(preStateSnapshot.snapshots).toHaveLength(0);

    // 1. Invalid proposal (overlapping blocks) MUST be rejected before touching SQLite or snapshots
    const baseBlocks = store.getState().blocksByTemplateId['tpl_default_weekday'];
    const overlappingBlocks: TimeBlock[] = baseBlocks.map((blk) =>
      blk.id === 'blk_slot_2' ? { ...blk, startMin: 520, endMin: 580 } : blk,
    );
    const invalidProposal: SchedulePlanProposal = {
      proposalId: 'prop_invalid_overlap',
      summary: '冲突测试提案',
      reasoning: '故意制造时间重叠',
      diffOps: [],
      proposedState: {
        templates: store.getState().templates,
        blocksByTemplateId: {
          tpl_default_weekday: overlappingBlocks,
        },
        weekdayMap: store.getState().weekdayMap,
        assignments: store.getState().assignments,
      },
      referencedSyllabusItemIds: [],
      repairAttempts: 0,
    };

    await expect(store.getState().applyAiProposal(invalidProposal)).rejects.toThrow(/OVERLAP/);
    expect((await scheduleRepo.getFullState()).snapshots).toHaveLength(0);
    expect(store.getState().assignments[0].subject).toBe('原定高等数学');

    // 2. Valid proposal: clone Tue template + shift Tue slot 1 to 08:40-09:30 + replace/add assignments
    const tueClonedId = 'tpl_day2_ai';
    const tueBlocks: TimeBlock[] = baseBlocks.map((blk) => {
      const cloned = {
        ...blk,
        id: `${tueClonedId}:${blk.id}`,
        templateId: tueClonedId,
      };
      if (blk.id === 'blk_slot_1') {
        return { ...cloned, startMin: 520, endMin: 570 }; // 08:40 - 09:30
      }
      return cloned;
    });

    const backendProposalJson = {
      proposal_id: 'prop_valid_99',
      summary: '调整周二第1节并安排英语精读与政治',
      reasoning: '已自动避开午休并隔离周二模板',
      diff_ops: [
        {
          op: 'clone_template',
          description: '为周二创建独立作息模板',
          day_of_week: 2,
          slot_index: null,
          before: { template_id: 'tpl_default_weekday' },
          after: { template_id: tueClonedId },
        },
        {
          op: 'assign_course',
          description: '安排周二第1节英语精读',
          day_of_week: 2,
          slot_index: 1,
          before: null,
          after: { subject: '英语精读' },
        },
      ],
      proposed_state: {
        templates: [
          ...serializeScheduleStateToBackend({
            templates: store.getState().templates,
            blocksByTemplateId: store.getState().blocksByTemplateId,
            weekdayMap: store.getState().weekdayMap,
            assignments: store.getState().assignments,
          }).templates,
          {
            id: tueClonedId,
            name: '周二AI优化',
            default_class_min: 50,
            default_break_min: 10,
            is_default: false,
            updated_at: fixedNow.getTime(),
          },
        ],
        blocks_by_template_id: {
          ...serializeScheduleStateToBackend({
            templates: store.getState().templates,
            blocksByTemplateId: store.getState().blocksByTemplateId,
            weekdayMap: store.getState().weekdayMap,
            assignments: store.getState().assignments,
          }).blocks_by_template_id,
          [tueClonedId]: tueBlocks.map((b) => ({
            id: b.id,
            template_id: b.templateId,
            section_group: b.sectionGroup,
            block_type: b.blockType,
            slot_index: b.slotIndex,
            title: b.title,
            start_min: b.startMin,
            end_min: b.endMin,
            sort_order: b.sortOrder,
            start_bell_sound: b.startBellSound,
            end_bell_sound: b.endBellSound,
          })),
        },
        weekday_map: {
          '1': 'tpl_default_weekday',
          '2': tueClonedId,
          '3': 'tpl_default_weekday',
          '4': 'tpl_default_weekday',
          '5': 'tpl_default_weekday',
          '6': 'tpl_default_weekday',
          '7': 'tpl_default_weekday',
        },
        assignments: [
          {
            id: 'asg_pre_ai',
            day_of_week: 1,
            slot_index: 1,
            subject: '高等数学（AI强化）',
            task_detail: '泰勒展开专题',
            syllabus_item_id: 'syl_1',
            source_ref: '第3章',
            color_hex: '#2563EB',
          },
          {
            id: 'asg_tue_1_ai',
            day_of_week: 2,
            slot_index: 1,
            subject: '英语精读',
            task_detail: '真题阅读2篇',
            syllabus_item_id: 'syl_2',
            source_ref: 'Unit 2',
            color_hex: '#0F766E',
          },
        ],
      },
      referenced_syllabus_item_ids: ['syl_1', 'syl_2'],
      repair_attempts: 1,
    };

    const parsedProposal = deserializePlanProposalFromBackend(backendProposalJson);
    const applyResult = await store.getState().applyAiProposal(parsedProposal);
    expect(applyResult.snapshotId).toBeTruthy();

    // Verify snapshot saved with exact reason and new state applied to SQLite + store
    const afterApplyDb = await scheduleRepo.getFullState();
    expect(afterApplyDb.snapshots).toHaveLength(1);
    expect(afterApplyDb.snapshots[0].id).toBe(applyResult.snapshotId);
    expect(afterApplyDb.snapshots[0].reason).toBe('AI 修改前自动备份');
    expect(afterApplyDb.templates).toHaveLength(2);
    expect(afterApplyDb.weekdayMap[2]).toBe(tueClonedId);
    expect(afterApplyDb.assignments).toHaveLength(2);

    const afterApplyStore = store.getState();
    expect(afterApplyStore.templates).toHaveLength(2);
    expect(afterApplyStore.weekdayMap[2]).toBe(tueClonedId);
    expect(afterApplyStore.assignments.find((a) => a.dayOfWeek === 2 && a.slotIndex === 1)?.subject).toBe(
      '英语精读',
    );

    // Verify bell queue rebuilt with new AI courses and Tue shifted time (08:40 = 520 min)
    const postAiBells = syncedBatches[syncedBatches.length - 1];
    const tueSlot1Bell = postAiBells.find(
      (e) => e.dateStr === '2026-12-15' && e.blockId === `${tueClonedId}:blk_slot_1` && e.edge === 'start',
    );
    expect(tueSlot1Bell).toBeDefined();
    expect(tueSlot1Bell?.title).toBe('第1节上课：英语精读');
    expect(tueSlot1Bell?.triggerAtMs).toBe(new Date(2026, 11, 15, 8, 40, 0, 0).getTime());

    // 3. One-tap Undo restores exact pre-AI state and rebuilds bell queue
    const undone = await store.getState().undoLastSnapshot();
    expect(undone).toBe(true);

    const afterUndoDb = await scheduleRepo.getFullState();
    expect(afterUndoDb.templates).toEqual(preStateSnapshot.templates);
    expect(afterUndoDb.blocksByTemplateId).toEqual(preStateSnapshot.blocksByTemplateId);
    expect(afterUndoDb.weekdayMap).toEqual(preStateSnapshot.weekdayMap);
    expect(afterUndoDb.assignments).toEqual(preStateSnapshot.assignments);

    const afterUndoStore = store.getState();
    expect(afterUndoStore.templates).toHaveLength(1);
    expect(afterUndoStore.weekdayMap[2]).toBe('tpl_default_weekday');
    expect(afterUndoStore.assignments).toHaveLength(1);
    expect(afterUndoStore.assignments[0].subject).toBe('原定高等数学');

    const postUndoBells = syncedBatches[syncedBatches.length - 1];
    const restoredMonBell = postUndoBells.find(
      (e) => e.dateStr === '2026-12-14' && e.blockId === 'blk_slot_1' && e.edge === 'start',
    );
    expect(restoredMonBell?.title).toBe('第1节上课：原定高等数学');
    expect(
      postUndoBells.some(
        (e) => e.dateStr === '2026-12-15' && e.blockId === `${tueClonedId}:blk_slot_1`,
      ),
    ).toBe(false);
  });

  it('ignores stale probeAiHealth() responses after setBackendUrl() or when superseded by a newer probe', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0);
    const resolvers = new Map<string, Array<(value: { online: boolean; model: string | null }) => void>>();

    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: syncBellsMock,
      probeHealth: (baseUrl: string) =>
        new Promise((resolve) => {
          const queue = resolvers.get(baseUrl) ?? [];
          queue.push(resolve);
          resolvers.set(baseUrl, queue);
        }),
      now: () => fixedNow,
    });

    await store.getState().bootstrap();
    await store.getState().setBackendUrl('http://old-backend:8000');

    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Start slow probe for old URL
    const oldProbePromise = store.getState().probeAiHealth();
    await flush();

    // Switch backendUrl while old probe is still in flight
    await store.getState().setBackendUrl('http://new-backend:8000');
    expect(store.getState().backendUrl).toBe('http://new-backend:8000');
    expect(store.getState().aiOnline).toBe(false);
    expect(store.getState().aiModel).toBeNull();

    // Start another slow probe + a newer faster probe on the new URL
    const slowNewProbePromise = store.getState().probeAiHealth();
    await flush();
    const fastNewProbePromise = store.getState().probeAiHealth();
    await flush();

    const newResolvers = resolvers.get('http://new-backend:8000') ?? [];
    expect(newResolvers).toHaveLength(2);
    // Resolve the newer probe first
    newResolvers[1]({ online: true, model: 'new-fast-model' });
    await fastNewProbePromise;

    expect(store.getState().aiOnline).toBe(true);
    expect(store.getState().aiModel).toBe('new-fast-model');

    // Now resolve the older slow probe on new-backend as offline AND the stale old-backend probe as online
    newResolvers[0]({ online: false, model: null });
    await slowNewProbePromise;

    const oldResolvers = resolvers.get('http://old-backend:8000') ?? [];
    expect(oldResolvers).toHaveLength(1);
    oldResolvers[0]({ online: true, model: 'stale-old-model' });
    await oldProbePromise;

    // Neither stale response may overwrite the latest probe result
    expect(store.getState().backendUrl).toBe('http://new-backend:8000');
    expect(store.getState().aiOnline).toBe(true);
    expect(store.getState().aiModel).toBe('new-fast-model');

    // Also verify switching URL clears state and a resolving old probe cannot set aiOnline=true
    const inFlightBeforeSwitch = store.getState().probeAiHealth();
    await flush();
    await store.getState().setBackendUrl('http://third-backend:8000');
    expect(store.getState().aiOnline).toBe(false);
    expect(store.getState().aiModel).toBeNull();

    const thirdPriorResolvers = resolvers.get('http://new-backend:8000') ?? [];
    thirdPriorResolvers[2]({ online: true, model: 'ghost-model' });
    await inFlightBeforeSwitch;

    expect(store.getState().aiOnline).toBe(false);
    expect(store.getState().aiModel).toBeNull();
  });

  it('returns { snapshotId, bellSyncWarning } without rejecting when post-SQLite bell sync fails', async () => {
    const fixedNow = new Date(2026, 11, 14, 6, 30, 0, 0);
    let failBellSync = false;
    const store = createAppStore({
      scheduleRepo,
      attendanceRepo,
      syncBells: async (events: BellEvent[]) => {
        if (failBellSync) {
          throw new Error('Notification permission revoked');
        }
        syncedBatches.push(events);
        return { cancelledCount: 0, scheduledCount: events.length };
      },
      now: () => fixedNow,
    });

    await store.getState().bootstrap();
    await store.getState().upsertCourse({
      id: 'asg_initial',
      dayOfWeek: 1,
      slotIndex: 1,
      subject: '原定数学',
      taskDetail: null,
      syllabusItemId: null,
      sourceRef: null,
      colorHex: '#2563EB',
    });

    const proposal: SchedulePlanProposal = {
      proposalId: 'prop_bell_warn',
      summary: '更换周一第1节为物理',
      reasoning: '测试 SQLite 提交后打铃刷新失败容错',
      diffOps: [],
      proposedState: {
        templates: store.getState().templates,
        blocksByTemplateId: store.getState().blocksByTemplateId,
        weekdayMap: store.getState().weekdayMap,
        assignments: [
          {
            id: 'asg_new_phys',
            dayOfWeek: 1,
            slotIndex: 1,
            subject: '大学物理',
            taskDetail: '刚体力学',
            syllabusItemId: 'syl_phys_1',
            sourceRef: '第2章',
            colorHex: '#0F766E',
          },
        ],
      },
      referencedSyllabusItemIds: ['syl_phys_1'],
      repairAttempts: 0,
    };

    failBellSync = true;
    const result = await store.getState().applyAiProposal(proposal);
    expect(result.snapshotId).toBeTruthy();
    expect(result.bellSyncWarning).toBeTruthy();
    expect(result.bellSyncWarning).toContain('Notification permission revoked');

    // SQLite & store state WERE committed atomically despite bell sync failure
    const afterDb = await scheduleRepo.getFullState();
    expect(afterDb.snapshots).toHaveLength(1);
    expect(afterDb.snapshots[0].id).toBe(result.snapshotId);
    expect(afterDb.assignments).toHaveLength(1);
    expect(afterDb.assignments[0].subject).toBe('大学物理');
    expect(store.getState().assignments[0].subject).toBe('大学物理');

    // Recovery & undo still work cleanly once bell sync is healthy again
    failBellSync = false;
    const undone = await store.getState().undoLastSnapshot();
    expect(undone).toBe(true);
    expect(store.getState().assignments[0].subject).toBe('原定数学');
  });
});

describe('createUtf8StreamDecoder and multipart boundary hardening', () => {
  it('decodes multi-byte Chinese UTF-8 characters split across chunk boundaries without stack overflow', async () => {
    const sample = '高等数学：极限与连续 🎯 考研冲刺（周三早读）';
    const encoded = new TextEncoder().encode(sample);
    const decoder = createUtf8StreamDecoder();

    // Feed 1 byte at a time so every 3-byte Chinese char and 4-byte emoji splits across calls
    let decoded = '';
    for (let i = 0; i < encoded.length; i += 1) {
      decoded += decoder.decode(encoded.subarray(i, i + 1), { stream: true });
    }
    decoded += decoder.decode();
    expect(decoded).toBe(sample);

    // Large payload (> 150KB) must decode cleanly without Function.prototype.apply stack overflow
    const bigBytes = new Uint8Array(160_000).fill(0x61); // 'a'
    const bigDecoded = createUtf8StreamDecoder().decode(bigBytes);
    expect(bigDecoded.length).toBe(160_000);

    // Verify streamGenerateSchedule SSE fallback when TextDecoder is absent in runtime
    const originalTextDecoder = globalThis.TextDecoder;
    const sseText =
      `event: stage\ndata: ${JSON.stringify({
        event: 'stage',
        stage: 'plan',
        repair_attempts: 0,
        violations: [],
        proposal: null,
        message: '正在分析中文课表约束',
      })}\n\n`;
    const sseBytes = new TextEncoder().encode(sseText);
    const splitByteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split directly inside multi-byte Chinese UTF-8 characters
        const cut1 = sseBytes.indexOf(0xe6) + 1; // middle of a 3-byte CJK char
        const cut2 = cut1 + 2;
        controller.enqueue(sseBytes.subarray(0, cut1));
        controller.enqueue(sseBytes.subarray(cut1, cut2));
        controller.enqueue(sseBytes.subarray(cut2));
        controller.close();
      },
    });

    (globalThis as { TextDecoder?: typeof TextDecoder }).TextDecoder = undefined;
    try {
      const events: PlannerStreamEvent[] = [];
      const state = buildSampleScheduleState();
      await streamGenerateSchedule(
        'http://127.0.0.1:8000',
        { state, goal: '测试无TextDecoder流式中文解码' },
        (ev) => events.push(ev),
        {
          fetchImpl: async () =>
            ({
              ok: true,
              status: 200,
              body: splitByteStream,
            }) as unknown as Response,
        },
      );
      expect(events).toHaveLength(1);
      expect(events[0].message).toBe('正在分析中文课表约束');
    } finally {
      (globalThis as { TextDecoder?: typeof TextDecoder }).TextDecoder = originalTextDecoder;
    }
  });

  it('guards multipart boundaries against subject and filename collisions and treats .markdown as text/markdown', () => {
    const baseBoundary = buildMultipartFormBody({
      filename: 'plain.txt',
      content: 'hello',
      lessonMinutes: 50,
    }).boundary;

    const hardened = buildMultipartFormBody({
      filename: `notes_${baseBoundary}.markdown`,
      content: `body_${baseBoundary}`,
      subject: `subj_${baseBoundary}`,
      lessonMinutes: 50,
    });
    expect(hardened.boundary).not.toBe(baseBoundary);
    expect(hardened.boundary.startsWith(baseBoundary)).toBe(true);
    expect(hardened.body).toContain('Content-Type: text/markdown; charset=utf-8');
  });
});

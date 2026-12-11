import { useStore, UseBoundStore } from 'zustand';
import { createStore, StoreApi } from 'zustand/vanilla';
import {
  AttendanceRepository,
  WeeklyAttendanceStats,
} from '../data/attendanceRepository';
import { openAppDatabase } from '../data/database';
import { SaveBlocksResult, ScheduleRepository, ScheduleValidationError } from '../data/scheduleRepository';
import { buildRollingBellQueue } from '../domain/bellQueue';
import { validateTimeBlocks } from '../domain/scheduleEngine';
import {
  AttendanceLog,
  AttendanceStatus,
  BellEvent,
  EditScope,
  ScheduleSnapshot,
  ScheduleTemplate,
  TimeBlock,
  WeeklyAssignment,
} from '../domain/types';
import {
  AiHealthStatus,
  probeHealth as defaultProbeHealth,
  SchedulePlanProposal,
} from '../services/aiClient';
import { syncBellQueue } from '../services/bellScheduler';

export const DEFAULT_BACKEND_URL = 'http://10.0.2.2:8000';

const PREF_MUTED_DATE_STR = 'muted_date_str';
const PREF_BACKEND_URL = 'backend_url';

export const WEEKDAY_NAMES: Readonly<Record<number, string>> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

export const ATTENDANCE_STATUS_BADGES: Readonly<
  Record<AttendanceStatus, { label: string; bg: string; fg: string }>
> = {
  completed: { label: '已完成', bg: '#DCFCE7', fg: '#166534' },
  partial: { label: '部分完成', bg: '#FEF3C7', fg: '#92400E' },
  missed: { label: '未开始', bg: '#FEE2E2', fg: '#991B1B' },
  skipped: { label: '已跳过', bg: '#E2E8F0', fg: '#475569' },
};

const EMPTY_WEEKLY_STATS: WeeklyAttendanceStats = {
  totalLogged: 0,
  completedCount: 0,
  partialCount: 0,
  missedCount: 0,
  onTimeCount: 0,
  completionRate: 0,
  onTimeRate: 0,
};

let logIdSequence = 0;

function nextAttendanceLogId(timestamp: number): string {
  logIdSequence += 1;
  return `att_${timestamp}_${logIdSequence}`;
}

/**
 * Formats a Date into local calendar `YYYY-MM-DD` without UTC day shift.
 */
export function formatLocalDateStr(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Converts JS Date.getDay() (`0=Sun..6=Sat`) to ISO weekday (`1=Mon..7=Sun`).
 */
export function getIsoWeekday(date: Date): number {
  const jsDay = date.getDay();
  return jsDay === 0 ? 7 : jsDay;
}

/**
 * Formats minute-of-day (`0..1440`) as `HH:MM`.
 */
export function formatMinuteOfDay(minuteOfDay: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.floor(minuteOfDay)));
  const hours = String(Math.floor(clamped / 60)).padStart(2, '0');
  const minutes = String(clamped % 60).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function getRollingWindowRange(endDate: Date, days = 7): { startDateStr: string; endDateStr: string } {
  const startDate = new Date(
    endDate.getFullYear(),
    endDate.getMonth(),
    endDate.getDate() - Math.max(0, days - 1),
    0,
    0,
    0,
    0,
  );
  return {
    startDateStr: formatLocalDateStr(startDate),
    endDateStr: formatLocalDateStr(endDate),
  };
}

export interface AppStoreDeps {
  scheduleRepo: ScheduleRepository;
  attendanceRepo: AttendanceRepository;
  syncBells: (events: BellEvent[]) => Promise<{
    cancelledCount: number;
    scheduledCount: number;
    usedInexactFallback?: boolean;
  }>;
  probeHealth?: (baseUrl: string) => Promise<AiHealthStatus>;
  now?: () => Date;
}

export interface CheckInClassInput {
  dateStr: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  checkedInAt: number;
  lateMinutes: number;
}

export interface RecordClassCompletionInput {
  dateStr: string;
  dayOfWeek: number;
  slotIndex: number;
  subject: string;
  completionStatus: AttendanceStatus;
  note: string | null;
}

export interface AppStoreState {
  initialized: boolean;
  templates: ScheduleTemplate[];
  blocksByTemplateId: Record<string, TimeBlock[]>;
  weekdayMap: Record<number, string>;
  assignments: WeeklyAssignment[];
  snapshots: ScheduleSnapshot[];
  recentLogs: AttendanceLog[];
  weeklyStats: WeeklyAttendanceStats;
  mutedDateStr: string | null;
  overflowWarnings: WeeklyAssignment[];
  backendUrl: string;
  aiOnline: boolean;
  aiModel: string | null;
  upcomingBells: BellEvent[];
  usedInexactFallback: boolean;
}

export interface ApplyAiProposalResult {
  snapshotId: string;
  bellSyncWarning?: string;
}

export interface AppStoreActions {
  bootstrap(): Promise<void>;
  upsertCourse(assignment: WeeklyAssignment): Promise<void>;
  deleteCourse(dayOfWeek: number, slotIndex: number): Promise<void>;
  updateBlocksWithScope(
    dayOfWeek: number,
    blocks: TimeBlock[],
    scope: EditScope,
    snapshotReason?: string,
  ): Promise<SaveBlocksResult>;
  undoLastSnapshot(): Promise<boolean>;
  toggleMuteToday(now?: Date): Promise<void>;
  checkInCurrentClass(params: CheckInClassInput): Promise<AttendanceLog>;
  recordClassCompletion(params: RecordClassCompletionInput): Promise<AttendanceLog>;
  refreshBellQueue(now?: Date): Promise<BellEvent[]>;
  setBackendUrl(url: string): Promise<void>;
  clearOverflowWarnings(): void;
  probeAiHealth(): Promise<boolean>;
  applyAiProposal(proposal: SchedulePlanProposal): Promise<ApplyAiProposalResult>;
}

export type AppStore = AppStoreState & AppStoreActions;

function createAppStoreInternal(
  resolveDeps: () => Promise<AppStoreDeps>,
  fallbackNow: () => Date,
): StoreApi<AppStore> {
  let probeSeq = 0;

  const getClockNow = async (): Promise<{ deps: AppStoreDeps; currentNow: Date }> => {
    const deps = await resolveDeps();
    const currentNow = (deps.now ?? fallbackNow)();
    return { deps, currentNow };
  };

  const loadScheduleIntoState = async (
    scheduleRepo: ScheduleRepository,
    set: (partial: Partial<AppStoreState>) => void,
    extra?: Partial<AppStoreState>,
  ): Promise<void> => {
    const full = await scheduleRepo.getFullState();
    set({
      templates: full.templates,
      blocksByTemplateId: full.blocksByTemplateId,
      weekdayMap: full.weekdayMap,
      assignments: full.assignments,
      snapshots: full.snapshots,
      ...extra,
    });
  };

  const loadAttendanceIntoState = async (
    attendanceRepo: AttendanceRepository,
    referenceDate: Date,
    set: (partial: Partial<AppStoreState>) => void,
  ): Promise<void> => {
    const { startDateStr, endDateStr } = getRollingWindowRange(referenceDate, 7);
    const [recentLogs, weeklyStats] = await Promise.all([
      attendanceRepo.getLogsInRange(startDateStr, endDateStr),
      attendanceRepo.getWeeklyStats(startDateStr, endDateStr),
    ]);
    set({ recentLogs, weeklyStats });
  };

  const syncQueueWithDeps = async (
    deps: AppStoreDeps,
    state: AppStoreState,
    targetNow: Date,
    set: (partial: Partial<AppStoreState>) => void,
  ): Promise<BellEvent[]> => {
    const events = buildRollingBellQueue({
      now: targetNow,
      horizonHours: 48,
      mutedDateStr: state.mutedDateStr,
      getDayPlan: (dayOfWeek: number) => {
        const templateId = state.weekdayMap[dayOfWeek];
        const blocks = templateId ? (state.blocksByTemplateId[templateId] ?? []) : [];
        const assignments = state.assignments.filter((a) => a.dayOfWeek === dayOfWeek);
        return { blocks, assignments };
      },
    });
    const result = await deps.syncBells(events);
    set({
      upcomingBells: events,
      usedInexactFallback: Boolean(result.usedInexactFallback),
    });
    return events;
  };

  return createStore<AppStore>()((set, get) => ({
    initialized: false,
    templates: [],
    blocksByTemplateId: {},
    weekdayMap: {},
    assignments: [],
    snapshots: [],
    recentLogs: [],
    weeklyStats: { ...EMPTY_WEEKLY_STATS },
    mutedDateStr: null,
    overflowWarnings: [],
    backendUrl: DEFAULT_BACKEND_URL,
    aiOnline: false,
    aiModel: null,
    upcomingBells: [],
    usedInexactFallback: false,

    async bootstrap(): Promise<void> {
      const { deps, currentNow } = await getClockNow();
      await deps.scheduleRepo.seedIfEmpty(currentNow.getTime());

      const [storedMutedDate, storedBackendUrl] = await Promise.all([
        deps.scheduleRepo.getPreference(PREF_MUTED_DATE_STR),
        deps.scheduleRepo.getPreference(PREF_BACKEND_URL),
      ]);

      const todayStr = formatLocalDateStr(currentNow);
      let normalizedMutedDate: string | null = storedMutedDate;
      if (
        storedMutedDate !== null &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(storedMutedDate) || storedMutedDate < todayStr)
      ) {
        normalizedMutedDate = null;
        await deps.scheduleRepo.setPreference(PREF_MUTED_DATE_STR, null);
      }

      const nextBackendUrl =
        storedBackendUrl !== null && storedBackendUrl.trim().length > 0
          ? storedBackendUrl
          : DEFAULT_BACKEND_URL;

      probeSeq += 1;
      await loadScheduleIntoState(deps.scheduleRepo, set, {
        initialized: true,
        mutedDateStr: normalizedMutedDate,
        backendUrl: nextBackendUrl,
      });
      await loadAttendanceIntoState(deps.attendanceRepo, currentNow, set);
      await get().refreshBellQueue(currentNow);
    },

    async upsertCourse(assignment: WeeklyAssignment): Promise<void> {
      const { deps, currentNow } = await getClockNow();
      await deps.scheduleRepo.upsertAssignment(assignment);
      await loadScheduleIntoState(deps.scheduleRepo, set);
      await get().refreshBellQueue(currentNow);
    },

    async deleteCourse(dayOfWeek: number, slotIndex: number): Promise<void> {
      const { deps, currentNow } = await getClockNow();
      await deps.scheduleRepo.deleteAssignment(dayOfWeek, slotIndex);
      await loadScheduleIntoState(deps.scheduleRepo, set);
      await get().refreshBellQueue(currentNow);
    },

    async updateBlocksWithScope(
      dayOfWeek: number,
      blocks: TimeBlock[],
      scope: EditScope,
      snapshotReason?: string,
    ): Promise<SaveBlocksResult> {
      const { deps, currentNow } = await getClockNow();
      const result = await deps.scheduleRepo.saveBlocksWithScope(
        dayOfWeek,
        blocks,
        scope,
        snapshotReason,
        currentNow.getTime(),
      );
      await loadScheduleIntoState(deps.scheduleRepo, set, {
        overflowWarnings: result.overflowAssignments,
      });
      await get().refreshBellQueue(currentNow);
      return result;
    },

    async undoLastSnapshot(): Promise<boolean> {
      const latest = get().snapshots[0];
      if (!latest) {
        return false;
      }
      const { deps, currentNow } = await getClockNow();
      await deps.scheduleRepo.restoreSnapshot(latest.id);
      await loadScheduleIntoState(deps.scheduleRepo, set, {
        overflowWarnings: [],
      });
      await get().refreshBellQueue(currentNow);
      return true;
    },

    async toggleMuteToday(now?: Date): Promise<void> {
      const { deps, currentNow } = await getClockNow();
      const targetNow = now ?? currentNow;
      const todayStr = formatLocalDateStr(targetNow);
      const prevMuted = get().mutedDateStr;
      const nextMuted = prevMuted === todayStr ? null : todayStr;
      await deps.scheduleRepo.setPreference(PREF_MUTED_DATE_STR, nextMuted);
      set({ mutedDateStr: nextMuted });
      try {
        await syncQueueWithDeps(deps, get(), targetNow, set);
      } catch (err) {
        set({ mutedDateStr: prevMuted });
        await deps.scheduleRepo.setPreference(PREF_MUTED_DATE_STR, prevMuted).catch(() => undefined);
        throw err;
      }
    },

    async checkInCurrentClass(params: CheckInClassInput): Promise<AttendanceLog> {
      const { deps, currentNow } = await getClockNow();
      const log = await deps.attendanceRepo.recordCheckIn({
        id: nextAttendanceLogId(params.checkedInAt),
        dateStr: params.dateStr,
        dayOfWeek: params.dayOfWeek,
        slotIndex: params.slotIndex,
        subject: params.subject,
        checkedInAt: params.checkedInAt,
        lateMinutes: params.lateMinutes,
        createdAt: params.checkedInAt,
      });
      await loadAttendanceIntoState(deps.attendanceRepo, currentNow, set);
      return log;
    },

    async recordClassCompletion(params: RecordClassCompletionInput): Promise<AttendanceLog> {
      const { deps, currentNow } = await getClockNow();
      const nowMs = currentNow.getTime();
      const log = await deps.attendanceRepo.recordCompletion({
        id: nextAttendanceLogId(nowMs),
        dateStr: params.dateStr,
        dayOfWeek: params.dayOfWeek,
        slotIndex: params.slotIndex,
        subject: params.subject,
        completionStatus: params.completionStatus,
        note: params.note,
        createdAt: nowMs,
      });
      await loadAttendanceIntoState(deps.attendanceRepo, currentNow, set);
      return log;
    },

    async refreshBellQueue(now?: Date): Promise<BellEvent[]> {
      const { deps, currentNow } = await getClockNow();
      return syncQueueWithDeps(deps, get(), now ?? currentNow, set);
    },

    async setBackendUrl(url: string): Promise<void> {
      probeSeq += 1;
      const prevUrl = get().backendUrl;
      set(
        prevUrl === url
          ? { backendUrl: url }
          : { backendUrl: url, aiOnline: false, aiModel: null },
      );
      const { deps } = await getClockNow();
      await deps.scheduleRepo.setPreference(PREF_BACKEND_URL, url);
    },

    clearOverflowWarnings(): void {
      set({ overflowWarnings: [] });
    },

    async probeAiHealth(): Promise<boolean> {
      const seq = (probeSeq += 1);
      const targetUrl = get().backendUrl;
      try {
        const { deps } = await getClockNow();
        const probeFn = deps.probeHealth ?? ((url: string) => defaultProbeHealth(url));
        const status = await probeFn(targetUrl);
        if (seq !== probeSeq || get().backendUrl !== targetUrl) {
          return get().aiOnline;
        }
        const online = Boolean(status?.online);
        const model =
          online && typeof status.model === 'string' && status.model.trim().length > 0
            ? status.model.trim()
            : null;
        set({ aiOnline: online, aiModel: model });
        return online;
      } catch {
        if (seq !== probeSeq || get().backendUrl !== targetUrl) {
          return get().aiOnline;
        }
        set({ aiOnline: false, aiModel: null });
        return false;
      }
    },

    async applyAiProposal(proposal: SchedulePlanProposal): Promise<ApplyAiProposalResult> {
      const proposedState = proposal?.proposedState;
      if (!proposedState || proposedState.templates.length === 0) {
        throw new Error('AI 提案缺少有效作息模板，已拒绝应用。');
      }

      for (const blocks of Object.values(proposedState.blocksByTemplateId)) {
        const violations = validateTimeBlocks(blocks);
        if (violations.length > 0) {
          throw new ScheduleValidationError(violations);
        }
      }

      const { deps, currentNow } = await getClockNow();
      const snapshot = await deps.scheduleRepo.applyFullStateAtomically(
        proposedState,
        'AI 修改前自动备份',
        currentNow.getTime(),
      );
      await loadScheduleIntoState(deps.scheduleRepo, set, {
        overflowWarnings: [],
      });
      let bellSyncWarning: string | undefined;
      try {
        await syncQueueWithDeps(deps, get(), currentNow, set);
      } catch (err: unknown) {
        const detail =
          err instanceof Error && err.message.trim()
            ? `（${err.message.trim()}）`
            : '';
        bellSyncWarning = `课表已保存至本地，但 48 小时打铃队列刷新失败${detail}，请稍后手动刷新或检查通知权限。`;
      }
      return bellSyncWarning
        ? { snapshotId: snapshot.id, bellSyncWarning }
        : { snapshotId: snapshot.id };
    },
  }));
}

/**
 * Creates an isolated Zustand store instance with injected repositories and bell sync.
 */
export function createAppStore(deps: AppStoreDeps): StoreApi<AppStore> {
  return createAppStoreInternal(async () => deps, deps.now ?? (() => new Date()));
}

let defaultDepsPromise: Promise<AppStoreDeps> | null = null;

function resolveDefaultDeps(): Promise<AppStoreDeps> {
  if (!defaultDepsPromise) {
    defaultDepsPromise = openAppDatabase()
      .then((db) => ({
        scheduleRepo: new ScheduleRepository(db),
        attendanceRepo: new AttendanceRepository(db),
        syncBells: (events: BellEvent[]) => syncBellQueue(events),
        probeHealth: (baseUrl: string) => defaultProbeHealth(baseUrl),
      }))
      .catch((err) => {
        defaultDepsPromise = null;
        throw err;
      });
  }
  return defaultDepsPromise;
}

const defaultAppStore = createAppStoreInternal(resolveDefaultDeps, () => new Date());

function useAppStoreImpl(): AppStore;
function useAppStoreImpl<U>(selector: (state: AppStore) => U): U;
function useAppStoreImpl<U>(selector?: (state: AppStore) => U) {
  return selector ? useStore(defaultAppStore, selector) : useStore(defaultAppStore);
}

/**
 * Singleton React hook & StoreApi for the ClassBegin offline mobile app.
 */
export const useAppStore: UseBoundStore<StoreApi<AppStore>> = Object.assign(useAppStoreImpl, {
  getState: defaultAppStore.getState,
  getInitialState: defaultAppStore.getInitialState,
  setState: defaultAppStore.setState,
  subscribe: defaultAppStore.subscribe,
});

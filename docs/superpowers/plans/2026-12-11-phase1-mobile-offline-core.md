# Phase 1: Mobile Offline Timetable & Bell App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the standalone, 100% offline-capable React Native (Expo Development Build + TypeScript) mobile app for self-learners with a customizable 9-segment / 8-hour / 50-minute school schedule, repeating Mon–Sun timetable, live classroom countdown & check-in, undo snapshots, and reliable Android exact-alarm notification bells.

**Architecture:** Clean layered offline-first mobile architecture inside `mobile/`: pure TypeScript domain engines (`scheduleEngine`, `bellQueue`) decoupled from persistence (`expo-sqlite` repositories) and native OS bridges (`@notifee/react-native` + `expo-av`). Every schedule mutation passes deterministic validation, preserves course assignments by `slot_index`, supports explicit `template` vs `day_only` edit scope, writes undo snapshots on batch changes, and idempotently rebuilds a rolling 48-hour exact-alarm notification queue.

**Tech Stack:** React Native, Expo Development Build (`expo-dev-client`), TypeScript, `expo-sqlite`, `zustand`, `@notifee/react-native`, `expo-av`, Jest (`ts-jest` / `jest-expo`).

**Spec:** `docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md`

## Global Constraints

- Platform: React Native (Expo Development Build + TypeScript) developed on Windows targeting Android emulator/device (keep code iOS-compatible; no local Mac/Xcode compilation required).
- Offline-First: Zero network or backend dependency for viewing/editing timetables, countdown, check-in, stats, undo, or ringing bells.
- Default Schedule Rules: Single class `50` minutes, break `10` minutes, `8` daily lessons (morning 3 + afternoon 3 + evening 2), `9` daily segments (`wakeup`, `breakfast`, `morning_read`, `morning_class`, `lunch`, `nap`, `afternoon_class`, `dinner`, `evening_study`) — all customizable.
- Timetable Model (1A): Repeating 7-day (`day_of_week: 1..7`) loop bound by `(day_of_week, slot_index)` with lightweight offline `source_ref` text.
- Bell Behavior (2A): Notification-based school bells via `@notifee/react-native` (`TriggerType.TIMESTAMP`, `alarmManager: { allowWhileIdle: true }`) + custom audio channels + `expo-av` foreground playback, respecting Silent/Vibrate/DND mode.
- Edit Safety: Shared template edits require explicit `scope: "template" | "day_only"`; slot reductions or template switches preserve assignments by `slot_index` and report overflow rather than cascade-deleting; batch edits save `schedule_snapshots` for one-tap Undo.

## Review Focus

1. **Midnight & week-boundary rollover in 48h bell queue:** Generating events at `23:55` on Sunday (`day_of_week = 7`) must seamlessly wrap into Monday (`1`) and Tuesday (`2`) with exact timestamps and no duplicate or dropped `07:00` wake-up bell. (Pinned in Task 3)
2. **Batch duration cascade collision:** Changing default class duration from `50` to `70` minutes pushes morning class 3 past `11:30` lunch; engine must flag the exact collision instead of producing overlapping blocks. (Pinned in Task 2)
3. **Shared template `day_only` isolation & slot-count reduction:** Editing Wednesday with `scope: "day_only"` must auto-clone a Wednesday template without mutating Mon/Tue/Thu/Fri; reducing daily slots from `8` to `6` must retain slots `1..6` and surface slots `7..8` as overflow instead of deleting them. (Pinned in Task 4)
4. **Foreground/background bell deduplication & holiday mute:** Foreground playback via `expo-av` must suppress duplicate notification sound; enabling "today muted" (`mutedDateStr`) must omit all remaining bells for today while preserving tomorrow's bells. (Pinned in Task 5)
5. **Atomic undo snapshot restoration:** Restoring a `schedule_snapshots` entry must atomically revert templates, blocks, weekday mappings, and assignments in one SQLite transaction and return the restored state for bell-queue rebuild. (Pinned in Task 4)

---

## File Structure

- `mobile/package.json`, `mobile/app.json`, `mobile/tsconfig.json`, `mobile/jest.config.js`: Expo Dev Build + TypeScript + Jest setup, Android exact-alarm & notification permissions, custom bell sound bundling.
- `mobile/src/domain/types.ts`: Shared domain types (`SectionGroup`, `BlockType`, `BellSoundId`, `ScheduleTemplate`, `TimeBlock`, `WeeklyAssignment`, `AttendanceLog`, `ScheduleSnapshot`, `BellEvent`, `ValidationViolation`, `EditScope`).
- `mobile/src/domain/defaultSchedule.ts`: Pure factory producing the spec's default 9-segment, 8-lesson (50m class / 10m break) template and Mon–Sun weekday bindings.
- `mobile/src/domain/scheduleEngine.ts`: Pure validation (`validateTimeBlocks`), live timeline state resolver (`resolveCurrentTimelineState`), and cascade duration recalculator (`recalculateClassDurations`).
- `mobile/src/domain/bellQueue.ts`: Pure 48-hour rolling bell event generator (`buildRollingBellQueue`) handling weekday wrap, midnight rollover, and holiday-mute date filtering.
- `mobile/src/data/database.ts`: `expo-sqlite` connection initializer and idempotent SQL migrations matching Spec Section 7.1.
- `mobile/src/data/scheduleRepository.ts`: Transactional CRUD for templates, time blocks, `template` vs `day_only` template cloning, `slot_index`-safe weekly assignments with overflow detection, and `schedule_snapshots` save/restore.
- `mobile/src/data/attendanceRepository.ts`: Check-in, post-class completion logging, and weekly attendance/focus statistics aggregation.
- `mobile/src/services/permissions.ts`: Android notification, exact-alarm (`SCHEDULE_EXACT_ALARM`), and battery-optimization guidance status checker.
- `mobile/src/services/bellScheduler.ts`: `@notifee/react-native` channel registration (4 custom school bell channels) and idempotent 48h trigger queue synchronization.
- `mobile/src/services/foregroundBell.ts`: Foreground `expo-av` audio player + active-state deduplication guard so foregrounded apps don't double-ring.
- `mobile/src/store/useAppStore.ts`: Zustand store coordinating repositories, live clock ticks, bell queue rebuilds, and holiday-mute preference.
- `mobile/src/screens/ClassroomScreen.tsx`: Home "classroom blackboard" screen with live countdown, current subject/task, next-class preview, and check-in / post-class completion modal.
- `mobile/src/screens/TimetableScreen.tsx`: Repeating Mon–Sun weekly timetable grid with cell editor (`subject`, `task_detail`, `color_hex`, offline `source_ref` display).
- `mobile/src/screens/ScheduleEditorScreen.tsx`: Full 9-segment & lesson customization editor with `template` vs `day_only` scope prompt, batch 50m/10m duration cascade, overflow warning banner, and one-tap Snapshot Undo.
- `mobile/src/screens/StatsScreen.tsx`: Weekly attendance rate, on-time ratio, completed lessons, and recent check-in logs.
- `mobile/src/screens/SettingsScreen.tsx`: Bell sound previews, global holiday-mute toggle, Android permission self-check checklist, and backend URL setting (for Phase 2).
- `mobile/src/components/PermissionChecklist.tsx`: Reusable Android permission & Silent/DND reminder checklist UI.
- `mobile/App.tsx`: Bottom-tab navigation shell, cold-start DB seed + bell queue sync, and foreground bell listener.

---

### Task 1: Project Scaffolding, Domain Types & Default 9-Segment / 8-Hour Seed Factory

**Files:**
- Create: `mobile/package.json`
- Create: `mobile/app.json`
- Create: `mobile/tsconfig.json`
- Create: `mobile/jest.config.js`
- Create: `mobile/src/domain/types.ts`
- Create: `mobile/src/domain/defaultSchedule.ts`
- Test: `mobile/__tests__/domain/defaultSchedule.test.ts`

**Interfaces:**
- Consumes: none
- Produces:
  - All core domain types in `mobile/src/domain/types.ts`
  - `createDefaultScheduleBundle(nowMs: number): { template: ScheduleTemplate; blocks: TimeBlock[]; weekdayMap: Record<number, string> }` in `mobile/src/domain/defaultSchedule.ts`

- [ ] **Step 1: Initialize Expo TypeScript project & Jest config in `mobile/`**

Create `mobile/` with Expo TypeScript template (`expo`, `expo-dev-client`, `expo-sqlite`, `expo-av`, `@notifee/react-native`, `zustand`, `@react-navigation/native`, `@react-navigation/bottom-tabs`, `jest`, `ts-jest`, `@types/jest`), configuring Android permissions (`POST_NOTIFICATIONS`, `SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`) in `mobile/app.json`.

- [ ] **Step 2: Write the failing test in `mobile/__tests__/domain/defaultSchedule.test.ts`**

```ts
import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';

describe('createDefaultScheduleBundle', () => {
  it('builds the spec default 9-segment 8-lesson 50m/10m schedule', () => {
    const bundle = createDefaultScheduleBundle(1700000000000);
    expect(bundle.template.defaultClassMin).toBe(50);
    expect(bundle.template.defaultBreakMin).toBe(10);
    expect(bundle.template.isDefault).toBe(true);

    const groups = new Set(bundle.blocks.map((b) => b.sectionGroup));
    expect(groups).toEqual(
      new Set([
        'wakeup', 'breakfast', 'morning_read', 'morning_class',
        'lunch', 'nap', 'afternoon_class', 'dinner', 'evening_study',
      ]),
    );

    const classSlots = bundle.blocks.filter((b) => b.blockType === 'class_slot');
    expect(classSlots).toHaveLength(8);
    expect(classSlots.map((b) => b.slotIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const slot of classSlots) {
      expect(slot.endMin - slot.startMin).toBe(50);
      expect(slot.startBellSound).toBe('class_start');
      expect(slot.endBellSound).toBe('class_end');
    }

    expect(bundle.blocks[0]).toMatchObject({ sectionGroup: 'wakeup', startMin: 420, endMin: 435 });
    expect(Object.keys(bundle.weekdayMap)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/domain/defaultSchedule.test.ts`
Expected: FAIL because `defaultSchedule.ts` does not exist yet.

- [ ] **Step 4: Implement `mobile/src/domain/types.ts` and `mobile/src/domain/defaultSchedule.ts`**

Define all domain types matching Spec Sections 5 & 7.1 (`BellSoundId = 'class_start' | 'class_end' | 'prep_bell' | 'gentle_chime'`, `EditScope = 'template' | 'day_only'`). Implement `createDefaultScheduleBundle(nowMs: number)` emitting the exact Spec Section 5.1 default timeline: `07:00-07:15` wakeup (`prep_bell`), `07:15-07:45` breakfast, `07:45-08:20` morning_read (`class_start`/`class_end`), morning slots 1–3 (`08:30-09:20`, `09:30-10:20`, `10:30-11:20`), `11:30-12:30` lunch, `12:30-13:50` nap (end `prep_bell`), afternoon slots 4–6 (`14:00-14:50`, `15:00-15:50`, `16:00-16:50`), `17:00-18:30` dinner, evening slots 7–8 (`18:30-19:20`, `19:30-20:20`).

- [ ] **Step 5: Run test to verify it passes**

Run: `cd mobile; npm test -- __tests__/domain/defaultSchedule.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add mobile/
git commit -m "feat(mobile): scaffold Expo TS project and default 9-segment 8-hour schedule"
```

---

### Task 2: Pure Schedule Engine — Validation, Timeline Resolver & Cascade Recalculation

**Files:**
- Create: `mobile/src/domain/scheduleEngine.ts`
- Test: `mobile/__tests__/domain/scheduleEngine.test.ts`

**Interfaces:**
- Consumes: `TimeBlock`, `WeeklyAssignment`, `ValidationViolation` from `mobile/src/domain/types.ts`
- Produces:
  - `validateTimeBlocks(blocks: TimeBlock[]): ValidationViolation[]`
  - `recalculateClassDurations(blocks: TimeBlock[], classMin: number, breakMin: number): { blocks: TimeBlock[]; violations: ValidationViolation[] }`
  - `resolveCurrentTimelineState(blocks: TimeBlock[], assignments: WeeklyAssignment[], nowMinuteOfDay: number): { status: 'in_block' | 'break' | 'idle'; currentBlock: TimeBlock | null; currentAssignment: WeeklyAssignment | null; nextBlock: TimeBlock | null; nextAssignment: WeeklyAssignment | null; remainingMin: number }`

- [ ] **Step 1: Write the failing tests in `mobile/__tests__/domain/scheduleEngine.test.ts`**

```ts
import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import {
  recalculateClassDurations,
  resolveCurrentTimelineState,
  validateTimeBlocks,
} from '../../src/domain/scheduleEngine';

describe('scheduleEngine', () => {
  it('detects out-of-range, inverted, and overlapping blocks', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    expect(validateTimeBlocks(blocks)).toEqual([]);

    const bad = [
      { ...blocks[0], startMin: 500, endMin: 480 },
      { ...blocks[1], startMin: 470, endMin: 510 },
    ];
    const violations = validateTimeBlocks(bad);
    expect(violations.map((v) => v.code)).toContain('INVALID_RANGE');
    expect(violations.map((v) => v.code)).toContain('OVERLAP');
  });

  it('recalculates class durations and flags collision with lunch when pushed past 11:30', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    const ok = recalculateClassDurations(blocks, 45, 10);
    expect(ok.violations).toEqual([]);
    const morning = ok.blocks.filter((b) => b.sectionGroup === 'morning_class');
    expect(morning.map((b) => [b.startMin, b.endMin])).toEqual([
      [510, 555], [565, 610], [620, 665],
    ]);

    // Review Focus #2: 70m classes push slot 3 past 11:30 (690) lunch
    const collided = recalculateClassDurations(blocks, 70, 10);
    expect(collided.violations.some((v) => v.code === 'OVERLAP')).toBe(true);
  });

  it('resolves in_block, break, and next assignment accurately', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    const assignments = [
      { id: 'a1', dayOfWeek: 1, slotIndex: 1, subject: '高等数学', taskDetail: '极限', sourceRef: null, syllabusItemId: null, colorHex: '#2563EB' },
      { id: 'a2', dayOfWeek: 1, slotIndex: 2, subject: '英语阅读', taskDetail: '真题1篇', sourceRef: null, syllabusItemId: null, colorHex: '#16A34A' },
    ];
    const inClass = resolveCurrentTimelineState(blocks, assignments, 520); // 08:40
    expect(inClass.status).toBe('in_block');
    expect(inClass.currentAssignment?.subject).toBe('高等数学');
    expect(inClass.remainingMin).toBe(40);

    const inBreak = resolveCurrentTimelineState(blocks, assignments, 565); // 09:25
    expect(inBreak.status).toBe('break');
    expect(inBreak.nextAssignment?.subject).toBe('英语阅读');
    expect(inBreak.remainingMin).toBe(5);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/domain/scheduleEngine.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `mobile/src/domain/scheduleEngine.ts`**

Implement `validateTimeBlocks` (checks `0 <= startMin < endMin <= 1440`, monotonic non-overlapping order, unique positive `slotIndex` on `class_slot`), `recalculateClassDurations` (anchors each `morning_class` / `afternoon_class` / `evening_study` group's first block `startMin`, cascades subsequent blocks in the same group by `classMin + breakMin`, then runs `validateTimeBlocks`), and `resolveCurrentTimelineState`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile; npm test -- __tests__/domain/scheduleEngine.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/domain/scheduleEngine.ts mobile/__tests__/domain/scheduleEngine.test.ts
git commit -m "feat(mobile): add pure schedule validation, cascade recalculation, and timeline resolver"
```

---

### Task 3: 48-Hour Rolling Bell Queue Generator

**Files:**
- Create: `mobile/src/domain/bellQueue.ts`
- Test: `mobile/__tests__/domain/bellQueue.test.ts`

**Interfaces:**
- Consumes: `TimeBlock`, `WeeklyAssignment`, `BellEvent` from `mobile/src/domain/types.ts`
- Produces:
  - `buildRollingBellQueue(params: { now: Date; horizonHours?: number; getDayPlan: (dayOfWeek: number) => { blocks: TimeBlock[]; assignments: WeeklyAssignment[] }; mutedDateStr?: string | null }): BellEvent[]`

- [ ] **Step 1: Write the failing tests in `mobile/__tests__/domain/bellQueue.test.ts`**

```ts
import { createDefaultScheduleBundle } from '../../src/domain/defaultSchedule';
import { buildRollingBellQueue } from '../../src/domain/bellQueue';

describe('buildRollingBellQueue', () => {
  it('wraps smoothly from Sunday 23:55 across Monday and Tuesday within 48h without duplicating 07:00 bell', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    // Review Focus #1: Sunday 2026-12-13 23:55 local time
    const sundayLate = new Date(2026, 11, 13, 23, 55, 0, 0);
    const events = buildRollingBellQueue({
      now: sundayLate,
      horizonHours: 48,
      getDayPlan: (dow) => ({
        blocks,
        assignments: dow === 1
          ? [{ id: 'a1', dayOfWeek: 1, slotIndex: 1, subject: '线性代数', taskDetail: null, sourceRef: null, syllabusItemId: null, colorHex: '#2563EB' }]
          : [],
      }),
    });

    const ids = events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(events[0].triggerAtMs).toBe(new Date(2026, 11, 14, 7, 0, 0, 0).getTime());
    expect(events[0].sound).toBe('prep_bell');
    const monSlot1Start = events.find(
      (e) => e.triggerAtMs === new Date(2026, 11, 14, 8, 30, 0, 0).getTime() && e.edge === 'start',
    );
    expect(monSlot1Start?.title).toContain('线性代数');
    expect(events.every((e) => e.triggerAtMs > sundayLate.getTime())).toBe(true);
    expect(events.every((e) => e.triggerAtMs <= sundayLate.getTime() + 48 * 3600 * 1000)).toBe(true);
  });

  it('omits mutedDateStr events while preserving next day bells', () => {
    const { blocks } = createDefaultScheduleBundle(0);
    const monMorning = new Date(2026, 11, 14, 6, 0, 0, 0);
    const events = buildRollingBellQueue({
      now: monMorning,
      horizonHours: 48,
      mutedDateStr: '2026-12-14',
      getDayPlan: () => ({ blocks, assignments: [] }),
    });
    expect(events.some((e) => e.dateStr === '2026-12-14')).toBe(false);
    expect(events.some((e) => e.dateStr === '2026-12-15')).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/domain/bellQueue.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `mobile/src/domain/bellQueue.ts`**

Iterate local calendar days covering `[now, now + horizonHours]`, map JS `getDay()` (`0=Sun..6=Sat`) to `1..7` (`7=Sun`), emit start/end `BellEvent` records where `startBellSound`/`endBellSound` is non-null, assign deterministic IDs (`${dateStr}:${block.id}:${edge}`), enrich class titles with the matching `slotIndex` assignment subject, skip `dateStr === mutedDateStr`, and sort ascending by `triggerAtMs`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile; npm test -- __tests__/domain/bellQueue.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/domain/bellQueue.ts mobile/__tests__/domain/bellQueue.test.ts
git commit -m "feat(mobile): add 48-hour rolling bell event queue generator"
```

---

### Task 4: Local SQLite Repositories, Template Scope Cloning, Slot-Index Preservation & Undo Snapshots

**Files:**
- Create: `mobile/src/data/database.ts`
- Create: `mobile/src/data/scheduleRepository.ts`
- Create: `mobile/src/data/attendanceRepository.ts`
- Test: `mobile/__tests__/data/scheduleRepository.test.ts`

**Interfaces:**
- Consumes: `ScheduleTemplate`, `TimeBlock`, `WeeklyAssignment`, `AttendanceLog`, `ScheduleSnapshot`, `EditScope` from `mobile/src/domain/types.ts`; `createDefaultScheduleBundle` from `mobile/src/domain/defaultSchedule.ts`; `validateTimeBlocks` from `mobile/src/domain/scheduleEngine.ts`
- Produces:
  - `initDatabase(db: SqliteLike): Promise<void>` in `mobile/src/data/database.ts`
  - `ScheduleRepository` (`seedIfEmpty`, `getFullState`, `saveBlocksWithScope(dayOfWeek, blocks, scope, snapshotReason?) -> { templateId: string; overflowAssignments: WeeklyAssignment[] }`, `upsertAssignment`, `deleteAssignment`, `saveSnapshot`, `listSnapshots`, `restoreSnapshot(snapshotId)`) in `mobile/src/data/scheduleRepository.ts`
  - `AttendanceRepository` (`recordCheckIn`, `recordCompletion`, `getLogsInRange(startDateStr, endDateStr)`, `getWeeklyStats(startDateStr, endDateStr)`) in `mobile/src/data/attendanceRepository.ts`

- [ ] **Step 1: Write the failing tests in `mobile/__tests__/data/scheduleRepository.test.ts`**

Use a lightweight in-memory SQLite adapter (`better-sqlite3` devDependency or SQLite interface shim) implementing `SqliteLike` (`execAsync`, `runAsync`, `getAllAsync`, `getFirstAsync`, `withTransactionAsync`) to test all SQL queries directly in Node/Jest:
- Test 1 (`seedIfEmpty`): seeds all 6 tables from Spec Section 7.1 once and is idempotent on second call.
- Test 2 (**Review Focus #3**): `saveBlocksWithScope(3, wedBlocksWith6Slots, 'day_only')` clones a new template for Wednesday (`day_of_week = 3`), leaves Mon/Tue/Thu/Fri still bound to the original 8-slot template, keeps Wednesday's assignments `1..6`, and returns Wednesday's assignments `7..8` in `overflowAssignments` without deleting them.
- Test 3 (**Review Focus #5**): `saveSnapshot` → mutate blocks & assignments → `restoreSnapshot(id)` atomically restores exact prior templates, blocks, weekday bindings, and assignments.
- Test 4 (`AttendanceRepository`): `recordCheckIn` + `recordCompletion` + `getWeeklyStats` computes on-time rate and completed count accurately.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/data/scheduleRepository.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `database.ts`, `scheduleRepository.ts`, and `attendanceRepository.ts`**

Create the exact 6 SQLite tables from Spec Section 7.1 (`schedule_templates`, `time_blocks`, `weekday_template_map`, `weekly_assignments`, `attendance_logs`, `schedule_snapshots`). Implement `saveBlocksWithScope` inside a transaction: run `validateTimeBlocks` first (throw on violations), save snapshot when `snapshotReason` provided, clone template & rebind `weekday_template_map` when `scope === 'day_only'` and template is shared by >1 day, replace `time_blocks`, and compute `overflowAssignments` where `assignment.slotIndex > maxSlotIndex`. Implement `restoreSnapshot` atomically in one transaction.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile; npm test -- __tests__/data/scheduleRepository.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/data/ mobile/__tests__/data/scheduleRepository.test.ts
git commit -m "feat(mobile): add SQLite repositories with day_only template cloning, slot safety, and undo snapshots"
```

---

### Task 5: Native Notification Bell Bridge, Foreground Deduplication & Android Permissions

**Files:**
- Create: `mobile/assets/sounds/README.md` (and bundle 4 CC0/synthesized short `.wav`/`.mp3` files: `class_start`, `class_end`, `prep_bell`, `gentle_chime`, configured for Android `res/raw`)
- Create: `mobile/src/services/permissions.ts`
- Create: `mobile/src/services/bellScheduler.ts`
- Create: `mobile/src/services/foregroundBell.ts`
- Test: `mobile/__tests__/services/bellScheduler.test.ts`

**Interfaces:**
- Consumes: `BellEvent`, `BellSoundId` from `mobile/src/domain/types.ts`
- Produces:
  - `checkBellPermissions(): Promise<{ notificationsGranted: boolean; exactAlarmGranted: boolean; batteryOptimizationDisabled: boolean }>` + `openExactAlarmSettings()` + `openBatterySettings()` in `mobile/src/services/permissions.ts`
  - `ensureBellChannels(notifeeApi): Promise<void>` and `syncBellQueue(events: BellEvent[], notifeeApi): Promise<{ cancelledCount: number; scheduledCount: number }>` in `mobile/src/services/bellScheduler.ts`
  - `handleIncomingBell(event: BellEvent, appState: 'active' | 'background', player: AudioPlayerLike): Promise<'played_foreground' | 'delegated_os_notification'>` in `mobile/src/services/foregroundBell.ts`

- [ ] **Step 1: Write the failing tests in `mobile/__tests__/services/bellScheduler.test.ts`**

Test against injected `notifeeApi` & `player` mocks:
- `ensureBellChannels` registers 4 distinct Android `HIGH` importance channels (`bell_class_start`, `bell_class_end`, `bell_prep_bell`, `bell_gentle_chime`) bound to their respective sound names without bypassing DND.
- `syncBellQueue` cancels existing trigger notifications before scheduling each `BellEvent` with `TriggerType.TIMESTAMP` and `alarmManager: { allowWhileIdle: true }` (idempotent rebuild).
- **Review Focus #4**: `handleIncomingBell(event, 'active', player)` plays via `player.play(event.sound)` and returns `'played_foreground'` (suppressing duplicate notification sound); `handleIncomingBell(event, 'background', player)` does not invoke `player.play` and returns `'delegated_os_notification'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/services/bellScheduler.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Add 4 lightweight synthesized CC0 bell audio files and implement `permissions.ts`, `bellScheduler.ts`, `foregroundBell.ts`**

Generate 4 clean, pleasant short WAV chimes (`class_start.wav`, `class_end.wav`, `prep_bell.wav`, `gentle_chime.wav`) into `mobile/assets/sounds/` and wire an Expo config plugin or `app.json` asset copy so Android builds include them in `res/raw/`. Implement the 3 service modules with clean dependency injection so unit tests run without native binaries.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile; npm test -- __tests__/services/bellScheduler.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add mobile/assets/sounds/ mobile/src/services/ mobile/__tests__/services/bellScheduler.test.ts mobile/app.json
git commit -m "feat(mobile): implement Notifee exact-alarm bell bridge, foreground dedupe, and Android permissions"
```

---

### Task 6: Zustand Store & Core Offline Screens (Classroom Board, Weekly Timetable & Attendance Stats)

**Files:**
- Create: `mobile/src/store/useAppStore.ts`
- Create: `mobile/src/screens/ClassroomScreen.tsx`
- Create: `mobile/src/screens/TimetableScreen.tsx`
- Create: `mobile/src/screens/StatsScreen.tsx`
- Test: `mobile/__tests__/store/useAppStore.test.ts`

**Interfaces:**
- Consumes: `ScheduleRepository`, `AttendanceRepository`, `resolveCurrentTimelineState`, `buildRollingBellQueue`, `syncBellQueue`
- Produces:
  - `useAppStore` (state: `templates`, `blocksByTemplateId`, `weekdayMap`, `assignments`, `snapshots`, `mutedDateStr`, `overflowWarnings`, `backendUrl`; actions: `bootstrap()`, `upsertCourse()`, `updateBlocksWithScope()`, `undoLastSnapshot()`, `toggleMuteToday()`, `checkInCurrentClass()`, `recordClassCompletion()`, `refreshBellQueue()`)

- [ ] **Step 1: Write the failing store test in `mobile/__tests__/store/useAppStore.test.ts`**

Test that `bootstrap()` seeds default schedule and triggers `syncBellQueue`; `upsertCourse()` persists and rebuilds the bell queue; `toggleMuteToday()` updates `mutedDateStr` and rebuilds the bell queue excluding today; `undoLastSnapshot()` restores prior state and rebuilds the bell queue.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/store/useAppStore.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `useAppStore.ts`, `ClassroomScreen.tsx`, `TimetableScreen.tsx`, and `StatsScreen.tsx`**

- `ClassroomScreen`: Live 1-second countdown blackboard showing current segment/subject/task, next class preview, day progress bar, "准时入座" check-in button, and post-class completion modal (`completed`/`partial`/`missed` + optional note).
- `TimetableScreen`: Clean Mon–Sun weekly grid with day switcher + overview grid, tap any cell to edit `subject`, `taskDetail`, `colorHex`, and view offline `sourceRef`.
- `StatsScreen`: Weekly attendance rate, on-time rate, completed class count, and recent check-in log list.

- [ ] **Step 4: Run tests and TypeScript typecheck**

Run: `cd mobile; npm test; npx tsc --noEmit`
Expected: All Jest suites PASS and zero TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/store/ mobile/src/screens/ClassroomScreen.tsx mobile/src/screens/TimetableScreen.tsx mobile/src/screens/StatsScreen.tsx mobile/__tests__/store/useAppStore.test.ts
git commit -m "feat(mobile): add Zustand store, classroom live board, weekly timetable, and stats screens"
```

---

### Task 7: Schedule & Bell Customization UI, Permission Checklist & App Shell

**Files:**
- Create: `mobile/src/components/PermissionChecklist.tsx`
- Create: `mobile/src/screens/ScheduleEditorScreen.tsx`
- Create: `mobile/src/screens/SettingsScreen.tsx`
- Create: `mobile/App.tsx`
- Test: `mobile/__tests__/domain/fullOfflineFlow.test.ts`

**Interfaces:**
- Consumes: `useAppStore`, `recalculateClassDurations`, `checkBellPermissions`, `handleIncomingBell`
- Produces: Complete runnable Phase 1 Android Expo Dev Build app with 4 bottom tabs (`今日教室`, `周课表`, `作息与统计`, `设置`) and an AI tab placeholder ready for Phase 2.

- [ ] **Step 1: Write end-to-end offline domain integration test in `mobile/__tests__/domain/fullOfflineFlow.test.ts`**

Simulate a full user day: bootstrap default 9-segment 8h schedule → assign courses to Monday slots 1–8 → change Wednesday duration via `recalculateClassDurations(45, 10)` and save with `scope: 'day_only'` → verify Monday stays 50m while Wednesday is 45m → generate 48h bell queue and verify exact Wednesday trigger times → undo snapshot and confirm Wednesday reverts to 50m.

- [ ] **Step 2: Run test to verify it passes/fails as expected**

Run: `cd mobile; npm test -- __tests__/domain/fullOfflineFlow.test.ts`

- [ ] **Step 3: Implement `PermissionChecklist.tsx`, `ScheduleEditorScreen.tsx`, `SettingsScreen.tsx`, and `App.tsx`**

- `ScheduleEditorScreen`: Add/edit/delete any of the 9 segments and class slots, batch update class/break minutes with live collision warnings, explicit prompt to pick "应用到所有共用此模板的星期 (`template`)" vs "仅修改今天 (`day_only`)", overflow assignment notice, and "撤销上次修改" button.
- `SettingsScreen`: Audition all 4 bell sounds via `expo-av`, global "今日暂停打铃（放假模式）" switch, `PermissionChecklist` (including explicit reminder that notification bells respect Silent/DND mode), and AI backend URL configuration input.
- `App.tsx`: Tab navigator, cold-start bootstrap, foreground bell subscription.

- [ ] **Step 4: Run full mobile test suite & TypeScript check**

Run: `cd mobile; npm test; npx tsc --noEmit`
Expected: All tests PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/components/ mobile/src/screens/ mobile/App.tsx mobile/__tests__/domain/fullOfflineFlow.test.ts
git commit -m "feat(mobile): complete Phase 1 offline schedule editor, permission self-check, and app navigation"
```

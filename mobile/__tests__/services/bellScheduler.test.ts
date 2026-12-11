import { BellEvent, BellSoundId } from '../../src/domain/types';
import {
  BELL_CHANNELS,
  cancelBellTrigger,
  ensureBellChannels,
  NotifeeLike,
  syncBellQueue,
} from '../../src/services/bellScheduler';
import { AudioPlayerLike, handleIncomingBell } from '../../src/services/foregroundBell';
import {
  checkBellPermissions,
  openBatterySettings,
  openExactAlarmSettings,
  PermissionsNotifeeLike,
} from '../../src/services/permissions';

function createMockNotifee(initialTriggerIds: string[] = []): {
  api: NotifeeLike;
  callOrder: string[];
  createdChannels: Array<{
    id: string;
    name: string;
    importance: number;
    sound?: string;
    bypassDnd?: boolean;
  }>;
  cancelledIds: string[];
  scheduledCalls: Array<{
    notification: {
      id?: string;
      title?: string;
      body?: string;
      android?: {
        channelId?: string;
        sound?: string;
        pressAction?: { id: string };
      };
    };
    trigger: {
      type: number;
      timestamp: number;
      alarmManager?: { allowWhileIdle?: boolean };
    };
  }>;
  activeTriggerIds: Set<string>;
} {
  const callOrder: string[] = [];
  const createdChannels: Array<{
    id: string;
    name: string;
    importance: number;
    sound?: string;
    bypassDnd?: boolean;
  }> = [];
  const cancelledIds: string[] = [];
  const scheduledCalls: Array<{
    notification: {
      id?: string;
      title?: string;
      body?: string;
      android?: {
        channelId?: string;
        sound?: string;
        pressAction?: { id: string };
      };
    };
    trigger: {
      type: number;
      timestamp: number;
      alarmManager?: { allowWhileIdle?: boolean };
    };
  }> = [];
  const activeTriggerIds = new Set<string>(initialTriggerIds);

  const api: NotifeeLike = {
    async createChannel(channel) {
      callOrder.push(`createChannel:${channel.id}`);
      createdChannels.push(channel);
      return channel.id;
    },
    async getTriggerNotificationIds() {
      callOrder.push('getTriggerNotificationIds');
      return Array.from(activeTriggerIds);
    },
    async cancelTriggerNotifications(notificationIds) {
      callOrder.push('cancelTriggerNotifications');
      const ids = notificationIds ?? Array.from(activeTriggerIds);
      for (const id of ids) {
        cancelledIds.push(id);
        activeTriggerIds.delete(id);
      }
    },
    async createTriggerNotification(notification, trigger) {
      callOrder.push(`createTriggerNotification:${notification.id ?? ''}`);
      scheduledCalls.push({ notification, trigger });
      if (notification.id) {
        activeTriggerIds.add(notification.id);
      }
      return notification.id ?? 'generated';
    },
  };

  return {
    api,
    callOrder,
    createdChannels,
    cancelledIds,
    scheduledCalls,
    activeTriggerIds,
  };
}

function makeBellEvent(overrides: Partial<BellEvent> = {}): BellEvent {
  return {
    id: '2026-12-14:blk_slot1:start',
    dateStr: '2026-12-14',
    triggerAtMs: 1_797_208_200_000,
    blockId: 'blk_slot1',
    edge: 'start',
    sound: 'class_start',
    title: '第1节上课：线性代数',
    body: '完成第3章特征值练习',
    ...overrides,
  };
}

describe('bellScheduler & foregroundBell & permissions', () => {
  it('ensureBellChannels registers 4 distinct Android HIGH importance channels without bypassing DND', async () => {
    const mock = createMockNotifee();
    await ensureBellChannels(mock.api);

    expect(mock.createdChannels).toHaveLength(4);

    const expectedSounds: BellSoundId[] = [
      'class_start',
      'class_end',
      'prep_bell',
      'gentle_chime',
    ];

    for (const sound of expectedSounds) {
      const def = BELL_CHANNELS[sound];
      expect(def.id).toBe(`bell_${sound}`);
      expect(def.sound).toBe(sound);

      const created = mock.createdChannels.find((ch) => ch.id === `bell_${sound}`);
      expect(created).toBeDefined();
      expect(created?.importance).toBe(4); // AndroidImportance.HIGH
      expect(created?.sound).toBe(sound);
      expect(created?.bypassDnd).toBe(false);
    }
  });

  it('syncBellQueue cancels existing trigger notifications first and schedules each event with TIMESTAMP + allowWhileIdle', async () => {
    const mock = createMockNotifee(['old-bell-1', 'old-bell-2']);
    const events: BellEvent[] = [
      makeBellEvent({
        id: '2026-12-14:blk_prep:start',
        sound: 'prep_bell',
        triggerAtMs: 1_797_202_800_000,
        title: '早读预备',
        body: '准备开始早读',
      }),
      makeBellEvent({
        id: '2026-12-14:blk_slot1:end',
        edge: 'end',
        sound: 'class_end',
        triggerAtMs: 1_797_211_200_000,
        title: '第1节下课：线性代数',
        body: '休息10分钟',
      }),
    ];

    const firstResult = await syncBellQueue(events, mock.api, {
      now: () => 1_797_000_000_000,
    });

    expect(firstResult).toEqual({
      cancelledCount: 2,
      scheduledCount: 2,
      usedInexactFallback: false,
    });
    expect(mock.cancelledIds).toEqual(['old-bell-1', 'old-bell-2']);

    const cancelIdx = mock.callOrder.indexOf('cancelTriggerNotifications');
    const firstScheduleIdx = mock.callOrder.indexOf(
      'createTriggerNotification:2026-12-14:blk_prep:start',
    );
    expect(cancelIdx).toBeGreaterThan(-1);
    expect(firstScheduleIdx).toBeGreaterThan(cancelIdx);

    expect(mock.scheduledCalls).toHaveLength(2);
    expect(mock.scheduledCalls[0]).toEqual({
      notification: {
        id: '2026-12-14:blk_prep:start',
        title: '早读预备',
        body: '准备开始早读',
        android: {
          channelId: 'bell_prep_bell',
          sound: 'prep_bell',
          pressAction: { id: 'default' },
        },
      },
      trigger: {
        type: 0, // TriggerType.TIMESTAMP
        timestamp: 1_797_202_800_000,
        alarmManager: { allowWhileIdle: true },
      },
    });
    expect(mock.scheduledCalls[1]).toEqual({
      notification: {
        id: '2026-12-14:blk_slot1:end',
        title: '第1节下课：线性代数',
        body: '休息10分钟',
        android: {
          channelId: 'bell_class_end',
          sound: 'class_end',
          pressAction: { id: 'default' },
        },
      },
      trigger: {
        type: 0,
        timestamp: 1_797_211_200_000,
        alarmManager: { allowWhileIdle: true },
      },
    });

    // Idempotent rebuild on a second sync replaces the previous triggers cleanly
    const secondEvent = makeBellEvent({
      id: '2026-12-14:blk_nap:start',
      sound: 'gentle_chime',
      triggerAtMs: 1_797_220_000_000,
    });
    const secondResult = await syncBellQueue([secondEvent], mock.api, {
      now: () => 1_797_000_000_000,
    });
    expect(secondResult).toEqual({
      cancelledCount: 2,
      scheduledCount: 1,
      usedInexactFallback: false,
    });
    expect(Array.from(mock.activeTriggerIds)).toEqual(['2026-12-14:blk_nap:start']);
  });

  it('syncBellQueue skips cancelTriggerNotifications when no prior triggers exist', async () => {
    const mock = createMockNotifee([]);
    const result = await syncBellQueue([makeBellEvent()], mock.api, {
      now: () => 1_797_000_000_000,
    });

    expect(result).toEqual({
      cancelledCount: 0,
      scheduledCount: 1,
      usedInexactFallback: false,
    });
    expect(mock.callOrder).not.toContain('cancelTriggerNotifications');
  });

  it('Critical #1: syncBellQueue falls back to inexact trigger scheduling when exact alarm throws SecurityException', async () => {
    const mock = createMockNotifee(['stale-id']);
    let exactAttemptCount = 0;

    const apiWithSecurityException: NotifeeLike = {
      ...mock.api,
      async createTriggerNotification(notification, trigger) {
        if (trigger.alarmManager) {
          exactAttemptCount += 1;
          throw new Error(
            'java.lang.SecurityException: Caller needs to hold android.permission.SCHEDULE_EXACT_ALARM',
          );
        }
        return mock.api.createTriggerNotification(notification, trigger);
      },
    };

    const events = [
      makeBellEvent({ id: 'evt_1', triggerAtMs: 1_797_202_800_000 }),
      makeBellEvent({ id: 'evt_2', triggerAtMs: 1_797_208_200_000 }),
    ];

    const result = await syncBellQueue(events, apiWithSecurityException, {
      now: () => 1_797_000_000_000,
    });

    expect(result).toEqual({
      cancelledCount: 1,
      scheduledCount: 2,
      usedInexactFallback: true,
    });
    // First event hit SecurityException and flipped fallback; second event skipped exact attempt.
    expect(exactAttemptCount).toBe(1);
    expect(mock.scheduledCalls).toHaveLength(2);
    expect(mock.scheduledCalls[0].trigger).toEqual({
      type: 0,
      timestamp: 1_797_202_800_000,
    });
    expect(mock.scheduledCalls[1].trigger).toEqual({
      type: 0,
      timestamp: 1_797_208_200_000,
    });
    expect(Array.from(mock.activeTriggerIds)).toEqual(['evt_1', 'evt_2']);
  });

  it('Critical #1: syncBellQueue uses inexact triggers immediately when getNotificationSettings reports exact alarms disabled', async () => {
    const mock = createMockNotifee([]);
    const apiWithDisabledExactAlarm: NotifeeLike = {
      ...mock.api,
      async getNotificationSettings() {
        return {
          authorizationStatus: 1,
          android: { alarm: 0 },
        };
      },
    };

    const result = await syncBellQueue(
      [makeBellEvent({ id: 'evt_disabled_exact', triggerAtMs: 1_797_202_800_000 })],
      apiWithDisabledExactAlarm,
      { now: () => 1_797_000_000_000 },
    );

    expect(result).toEqual({
      cancelledCount: 0,
      scheduledCount: 1,
      usedInexactFallback: true,
    });
    expect(mock.scheduledCalls[0].trigger).toEqual({
      type: 0,
      timestamp: 1_797_202_800_000,
    });
  });

  it('Important #2: syncBellQueue skips stale timestamps (<= now) and schedules all future events cleanly', async () => {
    const mock = createMockNotifee(['old_trigger']);
    const fixedNowMs = 1_797_205_000_000;

    const events = [
      makeBellEvent({ id: 'stale_past', triggerAtMs: fixedNowMs - 1_000 }),
      makeBellEvent({ id: 'stale_equal', triggerAtMs: fixedNowMs }),
      makeBellEvent({ id: 'future_1', triggerAtMs: fixedNowMs + 60_000 }),
      makeBellEvent({ id: 'future_2', triggerAtMs: fixedNowMs + 120_000 }),
    ];

    const apiRejectingStale: NotifeeLike = {
      ...mock.api,
      async createTriggerNotification(notification, trigger) {
        if (trigger.timestamp <= fixedNowMs) {
          throw new Error("'trigger.timestamp' date must be in the future.");
        }
        return mock.api.createTriggerNotification(notification, trigger);
      },
    };

    const result = await syncBellQueue(events, apiRejectingStale, {
      now: () => fixedNowMs,
    });

    expect(result).toEqual({
      cancelledCount: 1,
      scheduledCount: 2,
      usedInexactFallback: false,
    });
    expect(Array.from(mock.activeTriggerIds)).toEqual(['future_1', 'future_2']);

    // Also verifies default Date.now filtering when options.now is omitted
    const realNow = Date.now();
    const defaultNowMock = createMockNotifee();
    const defaultResult = await syncBellQueue(
      [
        makeBellEvent({ id: 'real_past', triggerAtMs: realNow - 5_000 }),
        makeBellEvent({ id: 'real_future', triggerAtMs: realNow + 600_000 }),
      ],
      defaultNowMock.api,
    );
    expect(defaultResult).toEqual({
      cancelledCount: 0,
      scheduledCount: 1,
      usedInexactFallback: false,
    });
    expect(Array.from(defaultNowMock.activeTriggerIds)).toEqual(['real_future']);
  });

  it('cancelBellTrigger cancels single trigger and displayed notification cleanly', async () => {
    const calls: string[] = [];
    await cancelBellTrigger('evt_single_1', {
      async cancelTriggerNotification(id) {
        calls.push(`trigger:${id}`);
      },
      async cancelTriggerNotifications(ids) {
        calls.push(`triggers:${(ids ?? []).join(',')}`);
      },
      async cancelDisplayedNotification(id) {
        calls.push(`displayed:${id}`);
      },
    });
    expect(calls).toEqual(['trigger:evt_single_1', 'displayed:evt_single_1']);

    const fallbackCalls: string[] = [];
    await cancelBellTrigger('evt_single_2', {
      async cancelTriggerNotifications(ids) {
        fallbackCalls.push(`triggers:${(ids ?? []).join(',')}`);
      },
    });
    expect(fallbackCalls).toEqual(['triggers:evt_single_2']);
  });

  it('Review Focus #4: handleIncomingBell plays via player in active state and suppresses duplicate OS notification', async () => {
    const played: BellSoundId[] = [];
    const cancelled: string[] = [];
    const player: AudioPlayerLike = {
      async play(sound) {
        played.push(sound);
      },
    };
    const event = makeBellEvent({ id: 'evt_fg_1', sound: 'gentle_chime' });

    const outcome = await handleIncomingBell(event, 'active', player, async (id) => {
      cancelled.push(id);
    });

    expect(outcome).toBe('played_foreground');
    expect(played).toEqual(['gentle_chime']);
    expect(cancelled).toEqual(['evt_fg_1']);

    // Also works without cancelDisplayed callback
    const outcomeNoCancel = await handleIncomingBell(event, 'active', player);
    expect(outcomeNoCancel).toBe('played_foreground');
    expect(played).toEqual(['gentle_chime', 'gentle_chime']);
  });

  it('Review Focus #4: handleIncomingBell delegates to OS notification in background state without calling player.play', async () => {
    const played: BellSoundId[] = [];
    const cancelled: string[] = [];
    const player: AudioPlayerLike = {
      async play(sound) {
        played.push(sound);
      },
    };
    const event = makeBellEvent({ id: 'evt_bg_1', sound: 'class_start' });

    const outcome = await handleIncomingBell(event, 'background', player, async (id) => {
      cancelled.push(id);
    });

    expect(outcome).toBe('delegated_os_notification');
    expect(played).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it('checkBellPermissions maps notification, exact alarm, and battery optimization states and opens settings', async () => {
    let openedAlarm = 0;
    let openedBattery = 0;

    const grantedApi: PermissionsNotifeeLike = {
      async getNotificationSettings() {
        return {
          authorizationStatus: 1, // AuthorizationStatus.AUTHORIZED
          android: { alarm: 1 }, // AndroidNotificationSetting.ENABLED
        };
      },
      async isBatteryOptimizationEnabled() {
        return false;
      },
      async openAlarmPermissionSettings() {
        openedAlarm += 1;
      },
      async openBatteryOptimizationSettings() {
        openedBattery += 1;
      },
    };

    const grantedStatus = await checkBellPermissions(grantedApi);
    expect(grantedStatus).toEqual({
      notificationsGranted: true,
      exactAlarmGranted: true,
      batteryOptimizationDisabled: true,
    });

    const restrictedApi: PermissionsNotifeeLike = {
      async getNotificationSettings() {
        return {
          authorizationStatus: 0, // AuthorizationStatus.DENIED
          android: { alarm: 0 }, // AndroidNotificationSetting.DISABLED
        };
      },
      async isBatteryOptimizationEnabled() {
        return true;
      },
      async openAlarmPermissionSettings() {
        openedAlarm += 1;
      },
      async openBatteryOptimizationSettings() {
        openedBattery += 1;
      },
    };

    const restrictedStatus = await checkBellPermissions(restrictedApi);
    expect(restrictedStatus).toEqual({
      notificationsGranted: false,
      exactAlarmGranted: false,
      batteryOptimizationDisabled: false,
    });

    await openExactAlarmSettings(grantedApi);
    await openBatterySettings(grantedApi);
    expect(openedAlarm).toBe(1);
    expect(openedBattery).toBe(1);
  });
});

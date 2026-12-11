import { BellEvent, BellSoundId } from '../domain/types';

// Match @notifee/react-native numeric enum values without importing native RN bridges at load time.
const ANDROID_IMPORTANCE_HIGH = 4;
const TRIGGER_TYPE_TIMESTAMP = 0;

export interface BellChannelConfig {
  id: string;
  name: string;
  sound: BellSoundId;
}

export const BELL_CHANNELS: Record<BellSoundId, BellChannelConfig> = {
  class_start: {
    id: 'bell_class_start',
    name: '上课铃声',
    sound: 'class_start',
  },
  class_end: {
    id: 'bell_class_end',
    name: '下课铃声',
    sound: 'class_end',
  },
  prep_bell: {
    id: 'bell_prep_bell',
    name: '预备提醒铃',
    sound: 'prep_bell',
  },
  gentle_chime: {
    id: 'bell_gentle_chime',
    name: '作息轻柔提醒',
    sound: 'gentle_chime',
  },
};

export interface NotifeeChannelInput {
  id: string;
  name: string;
  importance: number;
  sound?: string;
  bypassDnd?: boolean;
}

export interface NotifeeTriggerNotificationInput {
  id?: string;
  title?: string;
  body?: string;
  android?: {
    channelId?: string;
    sound?: string;
    pressAction?: { id: string };
  };
}

export interface NotifeeTimestampTriggerInput {
  type: number;
  timestamp: number;
  alarmManager?: {
    allowWhileIdle?: boolean;
  };
}

export interface NotifeeLike {
  createChannel(channel: NotifeeChannelInput): Promise<string>;
  getTriggerNotificationIds(): Promise<string[]>;
  cancelTriggerNotifications(notificationIds?: string[]): Promise<void>;
  createTriggerNotification(
    notification: NotifeeTriggerNotificationInput,
    trigger: NotifeeTimestampTriggerInput,
  ): Promise<string>;
  getNotificationSettings?: () => Promise<{
    authorizationStatus: number;
    android?: {
      alarm?: number;
    };
  }>;
  cancelTriggerNotification?: (notificationId: string) => Promise<void>;
  cancelDisplayedNotification?: (notificationId: string) => Promise<void>;
}

export interface SyncBellQueueOptions {
  now?: () => number;
}

export interface SyncBellQueueResult {
  cancelledCount: number;
  scheduledCount: number;
  usedInexactFallback: boolean;
}

const ANDROID_SETTING_ENABLED = 1;

function getDefaultNotifee(): NotifeeLike {
  // Lazy require keeps Node Jest tests decoupled from React Native native modules.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('@notifee/react-native') as { default: NotifeeLike };
  return mod.default;
}

/**
 * Registers the 4 Android HIGH-importance bell channels respecting Silent/Vibrate/DND mode.
 */
export async function ensureBellChannels(
  notifeeApi: NotifeeLike = getDefaultNotifee(),
): Promise<void> {
  for (const channel of Object.values(BELL_CHANNELS)) {
    await notifeeApi.createChannel({
      id: channel.id,
      name: channel.name,
      importance: ANDROID_IMPORTANCE_HIGH,
      sound: channel.sound,
      bypassDnd: false,
    });
  }
}

/**
 * Cancels a single pending Notifee trigger (and any displayed tray item) before foreground chime playback.
 */
export async function cancelBellTrigger(
  eventId: string,
  notifeeApi: Pick<
    NotifeeLike,
    'cancelTriggerNotification' | 'cancelTriggerNotifications' | 'cancelDisplayedNotification'
  > = getDefaultNotifee(),
): Promise<void> {
  if (notifeeApi.cancelTriggerNotification) {
    await notifeeApi.cancelTriggerNotification(eventId);
  } else {
    await notifeeApi.cancelTriggerNotifications([eventId]);
  }
  if (notifeeApi.cancelDisplayedNotification) {
    await notifeeApi.cancelDisplayedNotification(eventId);
  }
}

/**
 * Rebuilds all pending Notifee triggers idempotently from the rolling bell queue.
 * Skips stale events (`triggerAtMs <= now()`) and falls back to inexact triggers when
 * Android 14+ exact-alarm permission (`SCHEDULE_EXACT_ALARM`) is not granted.
 */
export async function syncBellQueue(
  events: BellEvent[],
  notifeeApi: NotifeeLike = getDefaultNotifee(),
  options: SyncBellQueueOptions = {},
): Promise<SyncBellQueueResult> {
  const nowFn = options.now ?? Date.now;

  const existingIds = await notifeeApi.getTriggerNotificationIds();
  if (existingIds.length > 0) {
    await notifeeApi.cancelTriggerNotifications(existingIds);
  }

  await ensureBellChannels(notifeeApi);

  let usedInexactFallback = false;
  if (notifeeApi.getNotificationSettings) {
    try {
      const settings = await notifeeApi.getNotificationSettings();
      if (settings.android !== undefined && settings.android.alarm !== ANDROID_SETTING_ENABLED) {
        usedInexactFallback = true;
      }
    } catch {
      // Probe failure is non-fatal; exact scheduling below catches SecurityException and falls back.
    }
  }

  let scheduledCount = 0;
  for (const event of events) {
    if (event.triggerAtMs <= nowFn()) {
      continue;
    }

    const channel = BELL_CHANNELS[event.sound];
    const notification: NotifeeTriggerNotificationInput = {
      id: event.id,
      title: event.title,
      body: event.body,
      android: {
        channelId: channel.id,
        sound: event.sound,
        pressAction: { id: 'default' },
      },
    };

    if (usedInexactFallback) {
      await notifeeApi.createTriggerNotification(notification, {
        type: TRIGGER_TYPE_TIMESTAMP,
        timestamp: event.triggerAtMs,
      });
      scheduledCount += 1;
      continue;
    }

    try {
      await notifeeApi.createTriggerNotification(notification, {
        type: TRIGGER_TYPE_TIMESTAMP,
        timestamp: event.triggerAtMs,
        alarmManager: {
          allowWhileIdle: true,
        },
      });
      scheduledCount += 1;
    } catch {
      if (event.triggerAtMs <= nowFn()) {
        continue;
      }
      await notifeeApi.createTriggerNotification(notification, {
        type: TRIGGER_TYPE_TIMESTAMP,
        timestamp: event.triggerAtMs,
      });
      usedInexactFallback = true;
      scheduledCount += 1;
    }
  }

  return {
    cancelledCount: existingIds.length,
    scheduledCount,
    usedInexactFallback,
  };
}

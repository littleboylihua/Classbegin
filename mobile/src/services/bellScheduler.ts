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
}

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
 * Rebuilds all pending Notifee exact-alarm triggers idempotently from the rolling bell queue.
 */
export async function syncBellQueue(
  events: BellEvent[],
  notifeeApi: NotifeeLike = getDefaultNotifee(),
): Promise<{ cancelledCount: number; scheduledCount: number }> {
  const existingIds = await notifeeApi.getTriggerNotificationIds();
  if (existingIds.length > 0) {
    await notifeeApi.cancelTriggerNotifications(existingIds);
  }

  await ensureBellChannels(notifeeApi);

  let scheduledCount = 0;
  for (const event of events) {
    const channel = BELL_CHANNELS[event.sound];
    await notifeeApi.createTriggerNotification(
      {
        id: event.id,
        title: event.title,
        body: event.body,
        android: {
          channelId: channel.id,
          sound: event.sound,
          pressAction: { id: 'default' },
        },
      },
      {
        type: TRIGGER_TYPE_TIMESTAMP,
        timestamp: event.triggerAtMs,
        alarmManager: {
          allowWhileIdle: true,
        },
      },
    );
    scheduledCount += 1;
  }

  return {
    cancelledCount: existingIds.length,
    scheduledCount,
  };
}

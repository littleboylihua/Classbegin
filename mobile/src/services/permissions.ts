export interface BellPermissionStatus {
  notificationsGranted: boolean;
  exactAlarmGranted: boolean;
  batteryOptimizationDisabled: boolean;
}

export interface PermissionsNotifeeLike {
  getNotificationSettings(): Promise<{
    authorizationStatus: number;
    android?: {
      alarm?: number;
    };
  }>;
  isBatteryOptimizationEnabled(): Promise<boolean>;
  openAlarmPermissionSettings(): Promise<void>;
  openBatteryOptimizationSettings(): Promise<void>;
}

const AUTHORIZATION_STATUS_AUTHORIZED = 1;
const ANDROID_SETTING_ENABLED = 1;

function getDefaultNotifee(): PermissionsNotifeeLike {
  // Lazy require keeps Node Jest tests decoupled from React Native native modules.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('@notifee/react-native') as { default: PermissionsNotifeeLike };
  return mod.default;
}

/**
 * Inspects Android notification, exact-alarm, and battery-optimization permissions.
 */
export async function checkBellPermissions(
  notifeeApi: PermissionsNotifeeLike = getDefaultNotifee(),
): Promise<BellPermissionStatus> {
  const [settings, batteryOptimizationEnabled] = await Promise.all([
    notifeeApi.getNotificationSettings(),
    notifeeApi.isBatteryOptimizationEnabled(),
  ]);

  return {
    notificationsGranted: settings.authorizationStatus >= AUTHORIZATION_STATUS_AUTHORIZED,
    exactAlarmGranted: settings.android?.alarm === ANDROID_SETTING_ENABLED,
    batteryOptimizationDisabled: !batteryOptimizationEnabled,
  };
}

/**
 * Opens Android system settings for exact alarm scheduling permission.
 */
export async function openExactAlarmSettings(
  notifeeApi: PermissionsNotifeeLike = getDefaultNotifee(),
): Promise<void> {
  await notifeeApi.openAlarmPermissionSettings();
}

/**
 * Opens Android system settings for disabling battery optimization.
 */
export async function openBatterySettings(
  notifeeApi: PermissionsNotifeeLike = getDefaultNotifee(),
): Promise<void> {
  await notifeeApi.openBatteryOptimizationSettings();
}

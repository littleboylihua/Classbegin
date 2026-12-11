import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  BellPermissionStatus,
  checkBellPermissions,
  openBatterySettings,
  openExactAlarmSettings,
} from '../services/permissions';

interface PermissionRowConfig {
  key: keyof BellPermissionStatus;
  title: string;
  subtitle: string;
  actionLabel: string;
  onPress: () => Promise<void>;
}

/**
 * Android bell reliability self-check checklist and 2A Silent/DND rule reminder.
 */
export function PermissionChecklist(): React.JSX.Element {
  const [status, setStatus] = useState<BellPermissionStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setChecking(true);
    setErrorMsg(null);
    try {
      const next = await checkBellPermissions();
      setStatus(next);
    } catch {
      setStatus(null);
      setErrorMsg('当前环境暂无法读取原生通知权限（需在 Android Development Build 中运行）。');
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void runCheck();
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void runCheck();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [runCheck]);

  const handleNotificationAction = async () => {
    setErrorMsg(null);
    try {
      // Lazy require keeps non-native test or Expo Go environments safe.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('@notifee/react-native') as {
        default: {
          requestPermission: () => Promise<{ authorizationStatus: number }>;
          openNotificationSettings?: () => Promise<void>;
        };
      };
      const result = await mod.default.requestPermission();
      if (result.authorizationStatus < 1 && mod.default.openNotificationSettings) {
        await mod.default.openNotificationSettings();
      }
      await runCheck();
    } catch {
      setErrorMsg('无法调起系统通知权限设置，请在系统设置中手动开启通知权限。');
    }
  };

  const handleOpenSettings = async (
    opener: () => Promise<void>,
    fallbackMessage: string,
  ): Promise<void> => {
    setErrorMsg(null);
    try {
      await opener();
    } catch {
      setErrorMsg(fallbackMessage);
    }
  };

  const rows: PermissionRowConfig[] = [
    {
      key: 'notificationsGranted',
      title: '系统通知权限（POST_NOTIFICATIONS）',
      subtitle: '用于触发上下课及作息提醒的高优先级本地通知',
      actionLabel: '授权/设置',
      onPress: handleNotificationAction,
    },
    {
      key: 'exactAlarmGranted',
      title: '精确闹钟权限（SCHEDULE_EXACT_ALARM）',
      subtitle: '保障 Android 12+ 到点准时响铃而不被延迟合并',
      actionLabel: '去设置',
      onPress: () =>
        handleOpenSettings(
          openExactAlarmSettings,
          '无法打开精确闹钟设置页，请在系统“闹钟和提醒”中手动允许。',
        ),
    },
    {
      key: 'batteryOptimizationDisabled',
      title: '电池优化白名单',
      subtitle: '关闭省电限制，防止锁屏或后台被系统冻结',
      actionLabel: '去设置',
      onPress: () =>
        handleOpenSettings(
          openBatterySettings,
          '无法打开电池优化设置页，请在系统应用设置中设为“不受限制”。',
        ),
    },
  ];

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <View style={styles.headerTextWrap}>
          <Text style={styles.title}>准时打铃权限自检</Text>
          <Text style={styles.subtitle}>确保锁屏或退后台后仍可准时响铃</Text>
        </View>
        <Pressable
          style={[styles.refreshBtn, checking && styles.refreshBtnDisabled]}
          onPress={() => void runCheck()}
          disabled={checking}
        >
          <Text style={styles.refreshBtnText}>{checking ? '检测中…' : '重新检测'}</Text>
        </Pressable>
      </View>

      {errorMsg ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{errorMsg}</Text>
        </View>
      ) : null}

      <View style={styles.rowsWrap}>
        {rows.map((row) => {
          const granted = status ? status[row.key] : false;
          const badgeBg = status === null ? '#E2E8F0' : granted ? '#DCFCE7' : '#FEF3C7';
          const badgeFg = status === null ? '#475569' : granted ? '#166534' : '#92400E';
          const badgeLabel = status === null ? '待检测' : granted ? '已开启' : '待开启';

          return (
            <View key={row.key} style={styles.rowCard}>
              <View style={styles.rowMain}>
                <View style={styles.rowTitleLine}>
                  <Text style={styles.rowTitle}>{row.title}</Text>
                  <View style={[styles.statusBadge, { backgroundColor: badgeBg }]}>
                    <Text style={[styles.statusBadgeText, { color: badgeFg }]}>{badgeLabel}</Text>
                  </View>
                </View>
                <Text style={styles.rowSubtitle}>{row.subtitle}</Text>
              </View>
              <Pressable style={styles.actionBtn} onPress={() => void row.onPress()}>
                <Text style={styles.actionBtnText}>{row.actionLabel}</Text>
              </Pressable>
            </View>
          );
        })}
      </View>

      <View style={styles.reminderCard}>
        <Text style={styles.reminderTitle}>🔔 校园铃声响铃规则提醒（2A 模式）</Text>
        <Text style={styles.reminderBody}>
          校园铃声采用系统高优先级通知，遵循手机静音/震动与勿扰设置（图书馆自习不打扰他人）；如夜间依赖
          07:00 起床铃，请保持通知音量开启或提前关闭勿扰模式。
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  headerTextWrap: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  subtitle: {
    fontSize: 12,
    color: '#64748B',
  },
  refreshBtn: {
    backgroundColor: '#14332B',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
  },
  refreshBtnDisabled: {
    opacity: 0.6,
  },
  refreshBtnText: {
    color: '#F8FAFC',
    fontSize: 12,
    fontWeight: '700',
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 10,
    padding: 10,
  },
  errorBannerText: {
    color: '#991B1B',
    fontSize: 12,
    lineHeight: 17,
  },
  rowsWrap: {
    gap: 8,
  },
  rowCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  rowMain: {
    flex: 1,
    gap: 4,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  rowTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  rowSubtitle: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 16,
  },
  actionBtn: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#0F766E',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  actionBtnText: {
    color: '#0F766E',
    fontSize: 12,
    fontWeight: '700',
  },
  reminderCard: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FCD34D',
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  reminderTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#92400E',
  },
  reminderBody: {
    fontSize: 12,
    color: '#78350F',
    lineHeight: 18,
  },
});

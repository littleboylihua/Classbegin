import React, { useEffect, useMemo, useState } from 'react';
import {
  AppState,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { Event as NotifeeEvent } from '@notifee/react-native';
import { BellEvent, BellSoundId } from './src/domain/types';
import { ClassroomScreen } from './src/screens/ClassroomScreen';
import { ScheduleEditorScreen } from './src/screens/ScheduleEditorScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { StatsScreen } from './src/screens/StatsScreen';
import { TimetableScreen } from './src/screens/TimetableScreen';
import { BELL_CHANNELS } from './src/services/bellScheduler';
import { createExpoAudioPlayer, handleIncomingBell } from './src/services/foregroundBell';
import { formatLocalDateStr, useAppStore } from './src/store/useAppStore';

export type RootTabParamList = {
  Classroom: undefined;
  Timetable: undefined;
  ScheduleAndStats: undefined;
  Settings: undefined;
  // Phase 2 reserved tab: AIAssistant: undefined;
};

const Tab = createBottomTabNavigator<RootTabParamList>();

const VALID_SOUNDS: ReadonlySet<BellSoundId> = new Set([
  'class_start',
  'class_end',
  'prep_bell',
  'gentle_chime',
]);

interface NotifeeAppBridge {
  onForegroundEvent?: (observer: (event: NotifeeEvent) => void) => () => void;
  onBackgroundEvent?: (observer: (event: NotifeeEvent) => Promise<void>) => void;
  cancelDisplayedNotification?: (id: string) => Promise<void>;
}

function getNotifeeBridge(): {
  notifee?: NotifeeAppBridge;
  deliveredType: number;
} | null {
  try {
    // Lazy require keeps Expo Go / Jest / non-native dev environments safe.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const notifeeMod = require('@notifee/react-native') as {
      default?: NotifeeAppBridge;
      EventType?: {
        DELIVERED?: number;
      };
    };
    return {
      notifee: notifeeMod.default,
      deliveredType: notifeeMod.EventType?.DELIVERED ?? 3,
    };
  } catch {
    return null;
  }
}

// Register headless Notifee background handler once at module load outside <App />.
try {
  const bridge = getNotifeeBridge();
  bridge?.notifee?.onBackgroundEvent?.(async () => {
    // 2A bells play directly via OS high-importance notification channel when backgrounded.
  });
} catch {
  // Graceful fallback outside Android/iOS native dev builds.
}

function resolveSoundFromNotification(
  sound?: string,
  channelId?: string,
): BellSoundId {
  if (sound && VALID_SOUNDS.has(sound as BellSoundId)) {
    return sound as BellSoundId;
  }
  const matched = Object.values(BELL_CHANNELS).find((ch) => ch.id === channelId);
  return matched?.sound ?? 'gentle_chime';
}

function TabIconBadge({
  glyph,
  focused,
}: {
  glyph: string;
  focused: boolean;
}): React.JSX.Element {
  return (
    <View style={[styles.tabIconWrap, focused && styles.tabIconWrapActive]}>
      <Text style={styles.tabIconGlyph}>{glyph}</Text>
    </View>
  );
}

/**
 * Combined wrapper for Schedule Customization and Attendance Statistics inside the 3rd tab.
 */
function ScheduleAndStatsScreen(): React.JSX.Element {
  const [subTab, setSubTab] = useState<'schedule' | 'stats'>('schedule');

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.segmentSafeArea}>
      <View style={styles.segmentHeader}>
        <View style={styles.segmentTrack}>
          <Pressable
            style={[styles.segmentBtn, subTab === 'schedule' && styles.segmentBtnActive]}
            onPress={() => setSubTab('schedule')}
          >
            <Text
              style={[styles.segmentBtnText, subTab === 'schedule' && styles.segmentBtnTextActive]}
            >
              作息自定义
            </Text>
          </Pressable>
          <Pressable
            style={[styles.segmentBtn, subTab === 'stats' && styles.segmentBtnActive]}
            onPress={() => setSubTab('stats')}
          >
            <Text
              style={[styles.segmentBtnText, subTab === 'stats' && styles.segmentBtnTextActive]}
            >
              出勤统计
            </Text>
          </Pressable>
        </View>
      </View>

      {subTab === 'schedule' ? (
        <ScheduleEditorScreen embedded />
      ) : (
        <StatsScreen embedded />
      )}
    </SafeAreaView>
  );
}

export default function App(): React.JSX.Element {
  const bootstrap = useAppStore((s) => s.bootstrap);
  const refreshBellQueue = useAppStore((s) => s.refreshBellQueue);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const audioPlayer = useMemo(() => createExpoAudioPlayer(), []);

  useEffect(() => {
    let active = true;

    void bootstrap().catch((err: unknown) => {
      if (!active) {
        return;
      }
      const message = err instanceof Error ? err.message : '初始化本地数据库失败';
      setBootstrapError(message);
    });

    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && useAppStore.getState().initialized) {
        void refreshBellQueue().catch(() => {
          // Non-fatal in non-native environments without Notifee linkage.
        });
      }
    });

    let unsubscribeForeground: (() => void) | null = null;
    try {
      const bridge = getNotifeeBridge();
      const notifee = bridge?.notifee;
      const deliveredType = bridge?.deliveredType ?? 3;

      if (notifee?.onForegroundEvent) {
        unsubscribeForeground = notifee.onForegroundEvent((event: NotifeeEvent) => {
          if (event.type !== deliveredType || !event.detail?.notification) {
            return;
          }

          const notification = event.detail.notification;
          const sound = resolveSoundFromNotification(
            notification.android?.sound,
            notification.android?.channelId,
          );
          const bellEvent: BellEvent = {
            id: notification.id ?? `fg_${Date.now()}`,
            dateStr: formatLocalDateStr(new Date()),
            triggerAtMs: Date.now(),
            blockId: notification.id ?? 'foreground',
            edge: notification.id?.endsWith(':end') ? 'end' : 'start',
            sound,
            title: notification.title ?? '校园铃声',
            body: notification.body ?? '',
          };

          const currentAppState: 'active' | 'background' =
            AppState.currentState === 'active' ? 'active' : 'background';

          void handleIncomingBell(bellEvent, currentAppState, audioPlayer, async (id) => {
            try {
              if (notifee.cancelDisplayedNotification) {
                await notifee.cancelDisplayedNotification(id);
              }
            } catch {
              // Ignore cancel errors if notification already dismissed.
            }
          }).catch(() => undefined);
        });
      }
    } catch {
      // Graceful fallback outside Android/iOS native dev builds.
    }

    return () => {
      active = false;
      appStateSubscription.remove();
      if (unsubscribeForeground) {
        unsubscribeForeground();
      }
    };
  }, [audioPlayer, bootstrap, refreshBellQueue]);

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      {bootstrapError ? (
        <View style={styles.errorToast}>
          <Text style={styles.errorToastText}>本地存储初始化异常：{bootstrapError}</Text>
        </View>
      ) : null}
      <NavigationContainer>
        <Tab.Navigator
          screenOptions={{
            headerShown: false,
            tabBarActiveTintColor: '#14332B',
            tabBarInactiveTintColor: '#64748B',
            tabBarStyle: styles.tabBar,
            tabBarLabelStyle: styles.tabBarLabel,
          }}
        >
          <Tab.Screen
            name="Classroom"
            component={ClassroomScreen}
            options={{
              title: '今日教室',
              tabBarIcon: ({ focused }) => <TabIconBadge glyph="🏫" focused={focused} />,
            }}
          />
          <Tab.Screen
            name="Timetable"
            component={TimetableScreen}
            options={{
              title: '周课表',
              tabBarIcon: ({ focused }) => <TabIconBadge glyph="📅" focused={focused} />,
            }}
          />
          <Tab.Screen
            name="ScheduleAndStats"
            component={ScheduleAndStatsScreen}
            options={{
              title: '作息与统计',
              tabBarIcon: ({ focused }) => <TabIconBadge glyph="⏱️" focused={focused} />,
            }}
          />
          <Tab.Screen
            name="Settings"
            component={SettingsScreen}
            options={{
              title: '设置',
              tabBarIcon: ({ focused }) => <TabIconBadge glyph="⚙️" focused={focused} />,
            }}
          />
        </Tab.Navigator>
      </NavigationContainer>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  tabBar: {
    backgroundColor: '#FFFFFF',
    borderTopColor: '#E2E8F0',
    borderTopWidth: 1,
    paddingTop: 4,
  },
  tabBarLabel: {
    fontSize: 11,
    fontWeight: '700',
  },
  tabIconWrap: {
    width: 28,
    height: 24,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabIconWrapActive: {
    backgroundColor: '#CCFBF1',
  },
  tabIconGlyph: {
    fontSize: 15,
  },
  segmentSafeArea: {
    flex: 1,
    backgroundColor: '#F5F6F2',
  },
  segmentHeader: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
    backgroundColor: '#F5F6F2',
  },
  segmentTrack: {
    flexDirection: 'row',
    backgroundColor: '#E2E8F0',
    borderRadius: 12,
    padding: 3,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 9,
    alignItems: 'center',
  },
  segmentBtnActive: {
    backgroundColor: '#FFFFFF',
  },
  segmentBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#475569',
  },
  segmentBtnTextActive: {
    color: '#14332B',
    fontWeight: '700',
  },
  errorToast: {
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#FECACA',
  },
  errorToastText: {
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
  },
});

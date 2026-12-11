import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Event as NotifeeEvent } from '@notifee/react-native';
import { BellEvent, BellSoundId } from './src/domain/types';
import { AiAssistantScreen } from './src/screens/AiAssistantScreen';
import { ClassroomScreen } from './src/screens/ClassroomScreen';
import { ScheduleEditorScreen } from './src/screens/ScheduleEditorScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { StatsScreen } from './src/screens/StatsScreen';
import { TimetableScreen } from './src/screens/TimetableScreen';
import { BELL_CHANNELS, cancelBellTrigger } from './src/services/bellScheduler';
import { createExpoAudioPlayer, handleIncomingBell } from './src/services/foregroundBell';
import { formatLocalDateStr, useAppStore } from './src/store/useAppStore';

export type RootTabParamList = {
  Classroom: undefined;
  Timetable: undefined;
  ScheduleAndStats: undefined;
  Settings: undefined;
  AIAssistant: undefined;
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
  cancelTriggerNotification?: (id: string) => Promise<void>;
  cancelTriggerNotifications?: (ids?: string[]) => Promise<void>;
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

function AppShell(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const initialized = useAppStore((s) => s.initialized);
  const upcomingBells = useAppStore((s) => s.upcomingBells);
  const usedInexactFallback = useAppStore((s) => s.usedInexactFallback);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const refreshBellQueue = useAppStore((s) => s.refreshBellQueue);
  const probeAiHealth = useAppStore((s) => s.probeAiHealth);

  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [inexactBannerDismissed, setInexactBannerDismissed] = useState(false);
  const [foregroundBellBanner, setForegroundBellBanner] = useState<BellEvent | null>(null);
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? 'active');
  const [timerNonce, setTimerNonce] = useState(0);

  const audioPlayer = useMemo(() => createExpoAudioPlayer(), []);
  const prevAppStateRef = useRef<string>(AppState.currentState ?? 'active');
  const foregroundTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledBellIdsRef = useRef<Set<string>>(new Set());

  const markBellHandled = useCallback((id: string) => {
    const handled = handledBellIdsRef.current;
    handled.add(id);
    if (handled.size > 200) {
      const oldest = Array.from(handled).slice(0, handled.size - 100);
      for (const oldId of oldest) {
        handled.delete(oldId);
      }
    }
  }, []);

  const showBellBanner = useCallback((event: BellEvent) => {
    setForegroundBellBanner(event);
    if (bannerTimerRef.current) {
      clearTimeout(bannerTimerRef.current);
    }
    bannerTimerRef.current = setTimeout(() => {
      setForegroundBellBanner((curr) => (curr?.id === event.id ? null : curr));
      bannerTimerRef.current = null;
    }, 12_000);
  }, []);

  useEffect(() => {
    if (!usedInexactFallback) {
      setInexactBannerDismissed(false);
    }
  }, [usedInexactFallback]);

  useEffect(() => {
    let active = true;

    void bootstrap()
      .then(() => {
        if (active) {
          void probeAiHealth();
        }
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        const message = err instanceof Error ? err.message : '初始化本地数据库失败';
        setBootstrapError(message);
      });

    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      const prevState = prevAppStateRef.current;
      prevAppStateRef.current = nextState;
      setAppState(nextState);

      if (nextState !== 'active' && foregroundTimerRef.current) {
        clearTimeout(foregroundTimerRef.current);
        foregroundTimerRef.current = null;
      }

      if (useAppStore.getState().initialized) {
        if (nextState === 'active' || prevState === 'active') {
          void refreshBellQueue().catch(() => {
            // Non-fatal in non-native environments without Notifee linkage.
          });
        }
        if (nextState === 'active') {
          void probeAiHealth();
        }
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
          const id = notification.id ?? `fg_${Date.now()}`;
          markBellHandled(id);

          const sound = resolveSoundFromNotification(
            notification.android?.sound,
            notification.android?.channelId,
          );
          const bellEvent: BellEvent = {
            id,
            dateStr: formatLocalDateStr(new Date()),
            triggerAtMs: Date.now(),
            blockId: id,
            edge: id.endsWith(':end') ? 'end' : 'start',
            sound,
            title: notification.title ?? '校园铃声',
            body: notification.body ?? '',
          };

          // Android already played the HIGH notification channel sound before DELIVERED fired;
          // show the in-app banner and dismiss the tray item without calling audioPlayer.play again.
          showBellBanner(bellEvent);
          setTimerNonce((n) => n + 1);

          if (notifee.cancelDisplayedNotification) {
            void notifee.cancelDisplayedNotification(id).catch(() => undefined);
          }
        });
      }
    } catch {
      // Graceful fallback outside Android/iOS native dev builds.
    }

    return () => {
      active = false;
      appStateSubscription.remove();
      if (foregroundTimerRef.current) {
        clearTimeout(foregroundTimerRef.current);
        foregroundTimerRef.current = null;
      }
      if (bannerTimerRef.current) {
        clearTimeout(bannerTimerRef.current);
        bannerTimerRef.current = null;
      }
      if (unsubscribeForeground) {
        unsubscribeForeground();
      }
    };
  }, [bootstrap, markBellHandled, probeAiHealth, refreshBellQueue, showBellBanner]);

  useEffect(() => {
    if (foregroundTimerRef.current) {
      clearTimeout(foregroundTimerRef.current);
      foregroundTimerRef.current = null;
    }

    if (!initialized || appState !== 'active') {
      return;
    }

    const nowMs = Date.now();
    const nextEvent = upcomingBells.find(
      (ev) => !handledBellIdsRef.current.has(ev.id) && ev.triggerAtMs > nowMs - 2000,
    );
    if (!nextEvent) {
      return;
    }

    const rawDelayMs = nextEvent.triggerAtMs - nowMs;
    if (rawDelayMs > 60_000) {
      foregroundTimerRef.current = setTimeout(() => {
        foregroundTimerRef.current = null;
        setTimerNonce((n) => n + 1);
      }, 60_000);
      return;
    }

    foregroundTimerRef.current = setTimeout(() => {
      foregroundTimerRef.current = null;
      if (AppState.currentState !== 'active' || handledBellIdsRef.current.has(nextEvent.id)) {
        setTimerNonce((n) => n + 1);
        return;
      }

      markBellHandled(nextEvent.id);
      showBellBanner(nextEvent);
      setTimerNonce((n) => n + 1);

      const notifee = getNotifeeBridge()?.notifee;
      void (async () => {
        try {
          if (notifee?.cancelTriggerNotification || notifee?.cancelTriggerNotifications) {
            await cancelBellTrigger(nextEvent.id, {
              cancelTriggerNotification: notifee.cancelTriggerNotification,
              cancelTriggerNotifications:
                notifee.cancelTriggerNotifications ?? (async () => undefined),
              cancelDisplayedNotification: notifee.cancelDisplayedNotification,
            });
          }
        } catch {
          // Ignore trigger cancel errors outside native Notifee environments.
        }

        try {
          await handleIncomingBell(nextEvent, 'active', audioPlayer, async (id) => {
            try {
              if (notifee?.cancelDisplayedNotification) {
                await notifee.cancelDisplayedNotification(id);
              }
            } catch {
              // Ignore cancel errors if notification already dismissed.
            }
          });
        } catch {
          // Ignore audio errors in environments without audio hardware.
        }
      })();
    }, Math.max(0, rawDelayMs));

    return () => {
      if (foregroundTimerRef.current) {
        clearTimeout(foregroundTimerRef.current);
        foregroundTimerRef.current = null;
      }
    };
  }, [
    appState,
    audioPlayer,
    initialized,
    markBellHandled,
    showBellBanner,
    timerNonce,
    upcomingBells,
  ]);

  const showInexactNotice = usedInexactFallback && !inexactBannerDismissed;

  return (
    <>
      <StatusBar style="dark" />
      {bootstrapError ? (
        <View style={[styles.errorToast, { paddingTop: insets.top + 8 }]}>
          <Text style={styles.errorToastText}>本地存储初始化异常：{bootstrapError}</Text>
          <Pressable style={styles.toastDismissBtn} onPress={() => setBootstrapError(null)}>
            <Text style={styles.toastDismissText}>关闭</Text>
          </Pressable>
        </View>
      ) : null}

      {showInexactNotice ? (
        <View
          style={[
            styles.inexactToast,
            { paddingTop: bootstrapError ? 8 : insets.top + 8 },
          ]}
        >
          <Text style={styles.inexactToastText}>
            未授予精确闹钟权限，当前使用系统省电闹钟兜底（可能略有延迟），请在「设置」中开启精确闹钟。
          </Text>
          <Pressable
            style={styles.inexactDismissBtn}
            onPress={() => setInexactBannerDismissed(true)}
          >
            <Text style={styles.inexactDismissText}>知道了</Text>
          </Pressable>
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
          <Tab.Screen
            name="AIAssistant"
            component={AiAssistantScreen}
            options={{
              title: 'AI 助手',
              tabBarIcon: ({ focused }) => <TabIconBadge glyph="✨" focused={focused} />,
            }}
          />
        </Tab.Navigator>
      </NavigationContainer>

      {foregroundBellBanner ? (
        <View style={[styles.bellBannerOverlay, { top: insets.top + 8 }]}>
          <View style={styles.bellBannerTextWrap}>
            <Text style={styles.bellBannerTitle}>🔔 {foregroundBellBanner.title}</Text>
            {foregroundBellBanner.body ? (
              <Text style={styles.bellBannerBody}>{foregroundBellBanner.body}</Text>
            ) : null}
          </View>
          <Pressable
            style={styles.bellBannerBtn}
            onPress={() => setForegroundBellBanner(null)}
          >
            <Text style={styles.bellBannerBtnText}>知道了</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

export default function App(): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <AppShell />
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
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#FECACA',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  errorToastText: {
    flex: 1,
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
  },
  toastDismissBtn: {
    backgroundColor: '#FEE2E2',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  toastDismissText: {
    color: '#991B1B',
    fontSize: 11,
    fontWeight: '700',
  },
  inexactToast: {
    backgroundColor: '#FFFBEB',
    paddingHorizontal: 14,
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#FDE68A',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  inexactToastText: {
    flex: 1,
    color: '#92400E',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  inexactDismissBtn: {
    backgroundColor: '#F59E0B',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  inexactDismissText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  bellBannerOverlay: {
    position: 'absolute',
    left: 12,
    right: 12,
    zIndex: 100,
    backgroundColor: '#14332B',
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: '#4ADE80',
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    shadowColor: '#0F172A',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  bellBannerTextWrap: {
    flex: 1,
    gap: 2,
  },
  bellBannerTitle: {
    color: '#F8FAFC',
    fontSize: 14,
    fontWeight: '700',
  },
  bellBannerBody: {
    color: '#A7F3D0',
    fontSize: 12,
  },
  bellBannerBtn: {
    backgroundColor: '#16A34A',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  bellBannerBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
});

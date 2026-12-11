import React, { useMemo } from 'react';
import {
  Platform,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  ATTENDANCE_STATUS_BADGES,
  useAppStore,
  WEEKDAY_NAMES,
} from '../store/useAppStore';

function formatPercent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

export interface StatsScreenProps {
  embedded?: boolean;
}

export function StatsScreen({ embedded = false }: StatsScreenProps = {}): React.JSX.Element {
  const weeklyStats = useAppStore((s) => s.weeklyStats);
  const recentLogs = useAppStore((s) => s.recentLogs);

  const sortedLogs = useMemo(
    () =>
      [...recentLogs].sort(
        (a, b) =>
          b.dateStr.localeCompare(a.dateStr) ||
          b.slotIndex - a.slotIndex ||
          b.createdAt - a.createdAt,
      ),
    [recentLogs],
  );

  const content = (
    <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <Text style={styles.pageTitle}>出勤与学习统计</Text>
          <Text style={styles.pageSubtitle}>近 7 天本地自律打卡汇总（离线实时更新）</Text>
        </View>

        {/* Summary metric cards */}
        <View style={styles.cardsGrid}>
          <View style={styles.statCard}>
            <Text style={styles.statLabel}>本周出勤率</Text>
            <Text style={[styles.statValue, { color: '#0F766E' }]}>
              {formatPercent(weeklyStats.completionRate)}
            </Text>
            <Text style={styles.statHint}>
              完全达标 {weeklyStats.completedCount} / {weeklyStats.totalLogged}
            </Text>
          </View>

          <View style={styles.statCard}>
            <Text style={styles.statLabel}>准点率</Text>
            <Text style={[styles.statValue, { color: '#2563EB' }]}>
              {formatPercent(weeklyStats.onTimeRate)}
            </Text>
            <Text style={styles.statHint}>准时入座 {weeklyStats.onTimeCount} 次</Text>
          </View>

          <View style={styles.statCard}>
            <Text style={styles.statLabel}>完成课时数</Text>
            <Text style={styles.statValue}>{weeklyStats.completedCount} 节</Text>
            <Text style={styles.statHint}>
              部分 {weeklyStats.partialCount} · 未开始 {weeklyStats.missedCount}
            </Text>
          </View>

          <View style={styles.statCard}>
            <Text style={styles.statLabel}>已记录总节数</Text>
            <Text style={styles.statValue}>{weeklyStats.totalLogged} 节</Text>
            <Text style={styles.statHint}>近 7 日课堂记录</Text>
          </View>
        </View>

        {/* Recent 7-day check-in logs */}
        <View style={styles.logsSection}>
          <Text style={styles.sectionTitle}>近 7 天打卡记录</Text>

          {sortedLogs.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>暂无打卡记录</Text>
              <Text style={styles.emptyBody}>
                在「今日教室」点击“准时入座（签到）”或记录课后完成度后，这里会自动生成统计。
              </Text>
            </View>
          ) : (
            sortedLogs.map((log) => {
              const badge = ATTENDANCE_STATUS_BADGES[log.completionStatus];
              let checkInLabel = '未签到';
              let checkInColor = '#64748B';
              if (log.checkedInAt !== null) {
                if (log.lateMinutes <= 0) {
                  checkInLabel = '准时入座';
                  checkInColor = '#16A34A';
                } else {
                  checkInLabel = `迟到 ${log.lateMinutes} 分钟`;
                  checkInColor = '#D97706';
                }
              }

              return (
                <View key={log.id} style={styles.logCard}>
                  <View style={styles.logTopRow}>
                    <View style={styles.logTitleWrap}>
                      <Text style={styles.logSubject}>{log.subject}</Text>
                      <Text style={styles.logMeta}>
                        {log.dateStr} · {WEEKDAY_NAMES[log.dayOfWeek] ?? ''} · 第{log.slotIndex}节
                      </Text>
                    </View>
                    <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: badge.fg }]}>
                        {badge.label}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.logSubRow}>
                    <Text style={[styles.lateText, { color: checkInColor }]}>{checkInLabel}</Text>
                  </View>

                  {log.note ? (
                    <View style={styles.noteBox}>
                      <Text style={styles.noteText}>备注：{log.note}</Text>
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      </ScrollView>
  );

  if (embedded) {
    return <View style={styles.embeddedContainer}>{content}</View>;
  }

  return <SafeAreaView style={styles.safeArea}>{content}</SafeAreaView>;
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F5F6F2',
    paddingTop: Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0,
  },
  embeddedContainer: {
    flex: 1,
    backgroundColor: '#F5F6F2',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 32,
    gap: 16,
  },
  header: {
    gap: 2,
  },
  pageTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
  },
  pageSubtitle: {
    fontSize: 12,
    color: '#64748B',
  },
  cardsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  statCard: {
    flexBasis: '46%',
    flexGrow: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 4,
  },
  statLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#64748B',
  },
  statValue: {
    fontSize: 26,
    fontWeight: '700',
    color: '#0F172A',
    fontVariant: ['tabular-nums'],
  },
  statHint: {
    fontSize: 11,
    color: '#64748B',
  },
  logsSection: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#1E293B',
  },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 20,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 6,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#334155',
  },
  emptyBody: {
    fontSize: 13,
    color: '#64748B',
    lineHeight: 19,
  },
  logCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  logTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 10,
  },
  logTitleWrap: {
    flex: 1,
    gap: 2,
  },
  logSubject: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  logMeta: {
    fontSize: 12,
    color: '#64748B',
  },
  statusBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  statusBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  logSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  lateText: {
    fontSize: 12,
    fontWeight: '600',
  },
  noteBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  noteText: {
    fontSize: 13,
    color: '#334155',
  },
});

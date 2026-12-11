import React, { useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { resolveCurrentTimelineState } from '../domain/scheduleEngine';
import { AttendanceLog, AttendanceStatus, TimeBlock, WeeklyAssignment } from '../domain/types';
import {
  ATTENDANCE_STATUS_BADGES,
  formatLocalDateStr,
  formatMinuteOfDay,
  getIsoWeekday,
  useAppStore,
  WEEKDAY_NAMES,
} from '../store/useAppStore';

interface CompletionTarget {
  slotIndex: number;
  title: string;
  subject: string;
}

const COMPLETION_OPTIONS: ReadonlyArray<{
  status: AttendanceStatus;
  label: string;
  activeBg: string;
  activeBorder: string;
  activeText: string;
}> = [
  {
    status: 'completed',
    label: '已完成',
    activeBg: '#DCFCE7',
    activeBorder: '#16A34A',
    activeText: '#166534',
  },
  {
    status: 'partial',
    label: '部分完成',
    activeBg: '#FEF3C7',
    activeBorder: '#D97706',
    activeText: '#92400E',
  },
  {
    status: 'missed',
    label: '未开始',
    activeBg: '#FEE2E2',
    activeBorder: '#DC2626',
    activeText: '#991B1B',
  },
];

function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function ClassroomScreen(): React.JSX.Element {
  const initialized = useAppStore((s) => s.initialized);
  const templates = useAppStore((s) => s.templates);
  const blocksByTemplateId = useAppStore((s) => s.blocksByTemplateId);
  const weekdayMap = useAppStore((s) => s.weekdayMap);
  const assignments = useAppStore((s) => s.assignments);
  const recentLogs = useAppStore((s) => s.recentLogs);
  const mutedDateStr = useAppStore((s) => s.mutedDateStr);
  const checkInCurrentClass = useAppStore((s) => s.checkInCurrentClass);
  const recordClassCompletion = useAppStore((s) => s.recordClassCompletion);

  const [now, setNow] = useState<Date>(() => new Date());
  const [modalTarget, setModalTarget] = useState<CompletionTarget | null>(null);
  const [selectedStatus, setSelectedStatus] = useState<AttendanceStatus>('completed');
  const [noteInput, setNoteInput] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    const timerId = setInterval(() => {
      setNow(new Date());
    }, 1000);
    return () => clearInterval(timerId);
  }, []);

  const todayStr = formatLocalDateStr(now);
  const dayOfWeek = getIsoWeekday(now);
  const isMutedToday = mutedDateStr === todayStr;

  const templateId = weekdayMap[dayOfWeek];
  const activeTemplate = useMemo(
    () => templates.find((t) => t.id === templateId) ?? null,
    [templates, templateId],
  );

  const dayBlocks = useMemo(() => {
    const raw = templateId ? (blocksByTemplateId[templateId] ?? []) : [];
    return [...raw].sort(
      (a, b) => a.startMin - b.startMin || a.sortOrder - b.sortOrder,
    );
  }, [templateId, blocksByTemplateId]);

  const dayAssignments = useMemo(
    () => assignments.filter((a) => a.dayOfWeek === dayOfWeek),
    [assignments, dayOfWeek],
  );

  const assignmentBySlot = useMemo(() => {
    const map = new Map<number, WeeklyAssignment>();
    for (const item of dayAssignments) {
      map.set(item.slotIndex, item);
    }
    return map;
  }, [dayAssignments]);

  const todayLogBySlot = useMemo(() => {
    const map = new Map<number, AttendanceLog>();
    for (const log of recentLogs) {
      if (log.dateStr === todayStr) {
        map.set(log.slotIndex, log);
      }
    }
    return map;
  }, [recentLogs, todayStr]);

  const nowMinuteOfDay = now.getHours() * 60 + now.getMinutes();
  const nowSecondsOfDay = nowMinuteOfDay * 60 + now.getSeconds();
  const timeline = useMemo(
    () => resolveCurrentTimelineState(dayBlocks, dayAssignments, nowMinuteOfDay),
    [dayBlocks, dayAssignments, nowMinuteOfDay],
  );

  let remainingSeconds = 0;
  if (timeline.status === 'in_block' && timeline.currentBlock) {
    remainingSeconds = Math.max(0, timeline.currentBlock.endMin * 60 - nowSecondsOfDay);
  } else if ((timeline.status === 'break' || timeline.status === 'idle') && timeline.nextBlock) {
    remainingSeconds = Math.max(0, timeline.nextBlock.startMin * 60 - nowSecondsOfDay);
  }

  const classBlocks = useMemo(
    () => dayBlocks.filter((b) => b.blockType === 'class_slot' && b.slotIndex !== null),
    [dayBlocks],
  );

  const completedClassCount = classBlocks.filter(
    (b) => b.slotIndex !== null && todayLogBySlot.get(b.slotIndex)?.completionStatus === 'completed',
  ).length;

  const dayProgressRatio = useMemo(() => {
    if (dayBlocks.length === 0) {
      return 0;
    }
    const startSec = dayBlocks[0].startMin * 60;
    const endSec = dayBlocks[dayBlocks.length - 1].endMin * 60;
    if (endSec <= startSec) {
      return 0;
    }
    return Math.max(0, Math.min(1, (nowSecondsOfDay - startSec) / (endSec - startSec)));
  }, [dayBlocks, nowSecondsOfDay]);

  const latestEndedClassBlock = useMemo(() => {
    let latest: TimeBlock | null = null;
    for (const block of classBlocks) {
      if (block.endMin <= nowMinuteOfDay) {
        latest = block;
      }
    }
    return latest;
  }, [classBlocks, nowMinuteOfDay]);

  const activeClassBlock =
    timeline.status === 'in_block' &&
    timeline.currentBlock?.blockType === 'class_slot' &&
    timeline.currentBlock.slotIndex !== null
      ? timeline.currentBlock
      : null;

  const activeClassLog =
    activeClassBlock && activeClassBlock.slotIndex !== null
      ? todayLogBySlot.get(activeClassBlock.slotIndex)
      : undefined;

  const openCompletionModal = (block: TimeBlock) => {
    if (block.slotIndex === null) {
      return;
    }
    const assignment = assignmentBySlot.get(block.slotIndex);
    const existing = todayLogBySlot.get(block.slotIndex);
    const status: AttendanceStatus =
      existing && existing.completionStatus !== 'skipped' ? existing.completionStatus : 'completed';

    setSelectedStatus(status);
    setNoteInput(existing?.note ?? '');
    setModalError(null);
    setModalTarget({
      slotIndex: block.slotIndex,
      title: block.title,
      subject: assignment?.subject ?? block.title,
    });
  };

  const handleCheckIn = async () => {
    if (!activeClassBlock || activeClassBlock.slotIndex === null || isSaving) {
      return;
    }
    setErrorBanner(null);
    setIsSaving(true);
    try {
      const subject = timeline.currentAssignment?.subject ?? activeClassBlock.title;
      const lateMinutes = Math.max(0, nowMinuteOfDay - activeClassBlock.startMin);
      await checkInCurrentClass({
        dateStr: todayStr,
        dayOfWeek,
        slotIndex: activeClassBlock.slotIndex,
        subject,
        checkedInAt: now.getTime(),
        lateMinutes,
      });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setErrorBanner(`签到失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveCompletion = async () => {
    if (!modalTarget || isSaving) {
      return;
    }
    setModalError(null);
    setIsSaving(true);
    try {
      const trimmed = noteInput.trim();
      await recordClassCompletion({
        dateStr: todayStr,
        dayOfWeek,
        slotIndex: modalTarget.slotIndex,
        subject: modalTarget.subject,
        completionStatus: selectedStatus,
        note: trimmed.length > 0 ? trimmed : null,
      });
      setModalTarget(null);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setModalError(`保存完成度记录失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  let boardStatusLabel = '作息休整';
  let boardPrimaryTitle = '今日作息已全部完成';
  let boardSubtitle = '休息片刻，明天按时响铃';

  if (timeline.status === 'in_block' && timeline.currentBlock) {
    const blk = timeline.currentBlock;
    const rangeLabel = `${formatMinuteOfDay(blk.startMin)} - ${formatMinuteOfDay(blk.endMin)}`;
    if (blk.blockType === 'class_slot') {
      boardStatusLabel = `${blk.title} · 上课中`;
      boardPrimaryTitle = timeline.currentAssignment?.subject ?? `${blk.title}（自习）`;
      boardSubtitle =
        timeline.currentAssignment?.taskDetail?.trim() || `时段 ${rangeLabel} · 保持专注`;
    } else {
      boardStatusLabel = `日常作息 · ${rangeLabel}`;
      boardPrimaryTitle = blk.title;
      boardSubtitle = '按作息节奏调整状态';
    }
  } else if (timeline.status === 'break' && timeline.nextBlock) {
    boardStatusLabel = '课间休息';
    boardPrimaryTitle = '课间休整';
    boardSubtitle = timeline.nextAssignment
      ? `下节预告：${timeline.nextBlock.title} ${timeline.nextAssignment.subject}`
      : `下一时段：${timeline.nextBlock.title}`;
  } else if (timeline.status === 'idle' && timeline.nextBlock) {
    boardStatusLabel = '尚未开课';
    boardPrimaryTitle = `即将开始：${timeline.nextBlock.title}`;
    boardSubtitle = `开始时间 ${formatMinuteOfDay(timeline.nextBlock.startMin)}`;
  }

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.topRow}>
          <View>
            <Text style={styles.pageTitle}>今日教室</Text>
            <Text style={styles.dateMeta}>
              {todayStr} · {WEEKDAY_NAMES[dayOfWeek]}
              {activeTemplate ? ` · ${activeTemplate.name}` : ''}
            </Text>
          </View>
          {isMutedToday ? (
            <View style={styles.mutedBadge}>
              <Text style={styles.mutedBadgeText}>今日静音中</Text>
            </View>
          ) : null}
        </View>

        {errorBanner ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{errorBanner}</Text>
            <Pressable style={styles.errorDismissBtn} onPress={() => setErrorBanner(null)}>
              <Text style={styles.errorDismissText}>关闭</Text>
            </Pressable>
          </View>
        ) : null}

        {!initialized ? (
          <View style={styles.loadingCard}>
            <Text style={styles.loadingText}>正在加载本地作息表与铃声队列…</Text>
          </View>
        ) : (
          <>
            {/* Chalkboard live countdown card */}
            <View style={styles.blackboard}>
              <View style={styles.blackboardTop}>
                <View style={styles.statusChip}>
                  <Text style={styles.statusChipText}>{boardStatusLabel}</Text>
                </View>
                <Text style={styles.clockNow}>
                  {`${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`}
                </Text>
              </View>

              <Text style={styles.boardSubject}>{boardPrimaryTitle}</Text>
              <Text style={styles.boardTask}>{boardSubtitle}</Text>

              {timeline.currentAssignment?.sourceRef ? (
                <View style={styles.sourceRefPill}>
                  <Text style={styles.sourceRefText}>
                    出处：{timeline.currentAssignment.sourceRef}
                  </Text>
                </View>
              ) : null}

              <View style={styles.countdownRow}>
                <Text style={styles.countdownDigits}>{formatCountdown(remainingSeconds)}</Text>
                <Text style={styles.countdownCaption}>
                  {timeline.status === 'in_block'
                    ? '本段剩余'
                    : timeline.nextBlock
                      ? '距离下一时段'
                      : '今日已完成'}
                </Text>
              </View>

              {/* Check-in & completion action row inside blackboard */}
              {activeClassBlock ? (
                <View style={styles.boardActions}>
                  {activeClassLog?.checkedInAt !== null && activeClassLog !== undefined ? (
                    <View style={styles.checkedInPill}>
                      <Text style={styles.checkedInPillText}>
                        {activeClassLog.lateMinutes === 0
                          ? '已准时入座'
                          : `已签到 · 迟到 ${activeClassLog.lateMinutes} 分钟`}
                      </Text>
                    </View>
                  ) : (
                    <Pressable
                      style={styles.checkInBtn}
                      onPress={() => void handleCheckIn()}
                      disabled={isSaving}
                    >
                      <Text style={styles.checkInBtnText}>准时入座（签到）</Text>
                    </Pressable>
                  )}

                  <Pressable
                    style={styles.completionBtn}
                    onPress={() => openCompletionModal(activeClassBlock)}
                  >
                    <Text style={styles.completionBtnText}>
                      {activeClassLog ? '更新本节完成度' : '记录完成度'}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>

            {/* Next class preview & day progress */}
            <View style={styles.summaryRow}>
              <View style={styles.summaryCard}>
                <Text style={styles.cardLabel}>下一时段预告</Text>
                {timeline.nextBlock ? (
                  <>
                    <Text style={styles.nextTitle} numberOfLines={1}>
                      {timeline.nextBlock.title}
                      {timeline.nextAssignment ? ` · ${timeline.nextAssignment.subject}` : ''}
                    </Text>
                    <Text style={styles.nextTime}>
                      {formatMinuteOfDay(timeline.nextBlock.startMin)} -{' '}
                      {formatMinuteOfDay(timeline.nextBlock.endMin)}
                    </Text>
                  </>
                ) : (
                  <Text style={styles.nextEmpty}>今日后续已无安排</Text>
                )}
              </View>
            </View>

            <View style={styles.progressCard}>
              <View style={styles.progressHeader}>
                <Text style={styles.cardLabel}>今日作息进度</Text>
                <Text style={styles.progressMeta}>
                  {Math.round(dayProgressRatio * 100)}% · 已完成 {completedClassCount}/
                  {classBlocks.length} 节
                </Text>
              </View>
              <View style={styles.progressTrack}>
                <View
                  style={[
                    styles.progressFill,
                    { width: `${Math.round(dayProgressRatio * 100)}%` },
                  ]}
                />
              </View>
            </View>

            {/* Quick post-class completion prompt during break/idle */}
            {!activeClassBlock && latestEndedClassBlock && latestEndedClassBlock.slotIndex !== null ? (
              <View style={styles.reviewBanner}>
                <View style={styles.reviewBannerInfo}>
                  <Text style={styles.reviewBannerTitle}>
                    课后复盘：{latestEndedClassBlock.title}
                    {assignmentBySlot.get(latestEndedClassBlock.slotIndex)
                      ? ` · ${assignmentBySlot.get(latestEndedClassBlock.slotIndex)?.subject}`
                      : ''}
                  </Text>
                  <Text style={styles.reviewBannerSub}>
                    {todayLogBySlot.get(latestEndedClassBlock.slotIndex)
                      ? `当前状态：${ATTENDANCE_STATUS_BADGES[todayLogBySlot.get(latestEndedClassBlock.slotIndex)!.completionStatus].label}`
                      : '下课后可点击右侧标记本节完成度与卡点备注'}
                  </Text>
                </View>
                <Pressable
                  style={styles.reviewBannerBtn}
                  onPress={() => openCompletionModal(latestEndedClassBlock)}
                >
                  <Text style={styles.reviewBannerBtnText}>打卡</Text>
                </Pressable>
              </View>
            ) : null}

            {/* Today's full timeline */}
            <View style={styles.timelineSection}>
              <Text style={styles.sectionTitle}>今日作息清单（点击课时可补录/修改完成度）</Text>
              {dayBlocks.map((block) => {
                const isCurrent = timeline.currentBlock?.id === block.id;
                const isClass = block.blockType === 'class_slot' && block.slotIndex !== null;
                const assignment =
                  isClass && block.slotIndex !== null
                    ? assignmentBySlot.get(block.slotIndex)
                    : undefined;
                const log =
                  isClass && block.slotIndex !== null
                    ? todayLogBySlot.get(block.slotIndex)
                    : undefined;
                const badge = log ? ATTENDANCE_STATUS_BADGES[log.completionStatus] : null;

                return (
                  <Pressable
                    key={block.id}
                    style={[
                      styles.blockRow,
                      isCurrent && styles.blockRowActive,
                      !isClass && styles.blockRowRoutine,
                    ]}
                    onPress={() => {
                      if (isClass) {
                        openCompletionModal(block);
                      }
                    }}
                    disabled={!isClass}
                  >
                    <View
                      style={[
                        styles.colorStripe,
                        {
                          backgroundColor: assignment?.colorHex ?? (isClass ? '#0F766E' : '#94A3B8'),
                        },
                      ]}
                    />
                    <View style={styles.blockContent}>
                      <View style={styles.blockTopLine}>
                        <Text style={styles.blockTime}>
                          {formatMinuteOfDay(block.startMin)} - {formatMinuteOfDay(block.endMin)}
                        </Text>
                        <Text style={styles.blockTitle}>
                          {block.title}
                          {assignment ? ` · ${assignment.subject}` : ''}
                        </Text>
                      </View>
                      {assignment?.taskDetail ? (
                        <Text style={styles.blockTask} numberOfLines={1}>
                          {assignment.taskDetail}
                        </Text>
                      ) : null}
                    </View>
                    {badge ? (
                      <View style={[styles.logBadge, { backgroundColor: badge.bg }]}>
                        <Text style={[styles.logBadgeText, { color: badge.fg }]}>{badge.label}</Text>
                      </View>
                    ) : isCurrent ? (
                      <View style={styles.liveTag}>
                        <Text style={styles.liveTagText}>进行中</Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>

      {/* Post-class completion modal */}
      <Modal
        visible={modalTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setModalTarget(null)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalBackdrop}
        >
          <ScrollView
            contentContainerStyle={styles.modalScrollCenter}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.modalCard}>
              <Text style={styles.modalTitle}>课后完成度记录</Text>
              {modalTarget ? (
                <Text style={styles.modalSubtitle}>
                  {modalTarget.title} · {modalTarget.subject}
                </Text>
              ) : null}

              <Text style={styles.inputLabel}>本节完成情况</Text>
              <View style={styles.optionRow}>
                {COMPLETION_OPTIONS.map((opt) => {
                  const active = selectedStatus === opt.status;
                  return (
                    <Pressable
                      key={opt.status}
                      style={[
                        styles.optionPill,
                        active && {
                          backgroundColor: opt.activeBg,
                          borderColor: opt.activeBorder,
                        },
                      ]}
                      onPress={() => setSelectedStatus(opt.status)}
                    >
                      <Text
                        style={[
                          styles.optionPillText,
                          active && { color: opt.activeText, fontWeight: '700' },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={styles.inputLabel}>卡点 / 复盘备注（可选）</Text>
              <TextInput
                style={styles.noteInput}
                value={noteInput}
                onChangeText={setNoteInput}
                placeholder="例如：第3题卡住，明天早读回顾"
                placeholderTextColor="#94A3B8"
                multiline
              />

              {modalError ? (
                <View style={styles.errorBanner}>
                  <Text style={styles.errorBannerText}>{modalError}</Text>
                  <Pressable style={styles.errorDismissBtn} onPress={() => setModalError(null)}>
                    <Text style={styles.errorDismissText}>关闭</Text>
                  </Pressable>
                </View>
              ) : null}

              <View style={styles.modalFooter}>
                <Pressable
                  style={styles.modalCancelBtn}
                  onPress={() => {
                    setModalError(null);
                    setModalTarget(null);
                  }}
                  disabled={isSaving}
                >
                  <Text style={styles.modalCancelText}>取消</Text>
                </Pressable>
                <Pressable
                  style={styles.modalSaveBtn}
                  onPress={() => void handleSaveCompletion()}
                  disabled={isSaving}
                >
                  <Text style={styles.modalSaveText}>{isSaving ? '保存中…' : '保存记录'}</Text>
                </Pressable>
              </View>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F5F6F2',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 32,
    gap: 12,
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  pageTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
  },
  dateMeta: {
    fontSize: 13,
    color: '#475569',
    marginTop: 2,
  },
  mutedBadge: {
    backgroundColor: '#FEF3C7',
    borderColor: '#F59E0B',
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  mutedBadgeText: {
    color: '#92400E',
    fontSize: 12,
    fontWeight: '600',
  },
  loadingCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 20,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  loadingText: {
    color: '#475569',
    fontSize: 14,
  },
  blackboard: {
    backgroundColor: '#14332B',
    borderRadius: 18,
    padding: 18,
    borderWidth: 2,
    borderColor: '#275347',
  },
  blackboardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  statusChip: {
    backgroundColor: '#1F4B3F',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusChipText: {
    color: '#A7F3D0',
    fontSize: 12,
    fontWeight: '600',
  },
  clockNow: {
    color: '#CBD5E1',
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  boardSubject: {
    color: '#F8FAFC',
    fontSize: 24,
    fontWeight: '700',
    marginTop: 12,
  },
  boardTask: {
    color: '#CBD5E1',
    fontSize: 14,
    marginTop: 4,
  },
  sourceRefPill: {
    alignSelf: 'flex-start',
    backgroundColor: '#1E463B',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    marginTop: 8,
  },
  sourceRefText: {
    color: '#FDE68A',
    fontSize: 12,
    fontWeight: '500',
  },
  countdownRow: {
    marginTop: 16,
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 10,
  },
  countdownDigits: {
    color: '#FDE68A',
    fontSize: 44,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    letterSpacing: 1,
  },
  countdownCaption: {
    color: '#A7F3D0',
    fontSize: 13,
    fontWeight: '500',
  },
  boardActions: {
    marginTop: 16,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  checkInBtn: {
    backgroundColor: '#16A34A',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
  },
  checkInBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  checkedInPill: {
    backgroundColor: '#1D4ED8',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
  },
  checkedInPillText: {
    color: '#EFF6FF',
    fontSize: 13,
    fontWeight: '600',
  },
  completionBtn: {
    backgroundColor: '#1F4B3F',
    borderWidth: 1,
    borderColor: '#4ADE80',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
  },
  completionBtnText: {
    color: '#ECFDF5',
    fontSize: 13,
    fontWeight: '600',
  },
  summaryRow: {
    flexDirection: 'row',
    gap: 12,
  },
  summaryCard: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  cardLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#64748B',
  },
  nextTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
    marginTop: 6,
  },
  nextTime: {
    fontSize: 13,
    color: '#0F766E',
    fontWeight: '600',
    marginTop: 2,
  },
  nextEmpty: {
    fontSize: 14,
    color: '#64748B',
    marginTop: 6,
  },
  progressCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  progressHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  progressMeta: {
    fontSize: 12,
    fontWeight: '600',
    color: '#0F766E',
  },
  progressTrack: {
    height: 8,
    backgroundColor: '#E2E8F0',
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#0F766E',
    borderRadius: 999,
  },
  reviewBanner: {
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  reviewBannerInfo: {
    flex: 1,
  },
  reviewBannerTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E3A8A',
  },
  reviewBannerSub: {
    fontSize: 12,
    color: '#3B82F6',
    marginTop: 2,
  },
  reviewBannerBtn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
  },
  reviewBannerBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  timelineSection: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#334155',
    marginBottom: 2,
  },
  blockRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  blockRowActive: {
    borderColor: '#0F766E',
    backgroundColor: '#F0FDFA',
  },
  blockRowRoutine: {
    backgroundColor: '#F8FAFC',
  },
  colorStripe: {
    width: 4,
    height: 32,
    borderRadius: 4,
  },
  blockContent: {
    flex: 1,
  },
  blockTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  blockTime: {
    fontSize: 12,
    color: '#64748B',
    fontVariant: ['tabular-nums'],
  },
  blockTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#0F172A',
  },
  blockTask: {
    fontSize: 12,
    color: '#475569',
    marginTop: 2,
  },
  logBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  logBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  liveTag: {
    backgroundColor: '#CCFBF1',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  liveTagText: {
    color: '#0F766E',
    fontSize: 11,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    padding: 20,
  },
  modalScrollCenter: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#EF4444',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  errorBannerText: {
    flex: 1,
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  errorDismissBtn: {
    backgroundColor: '#FEE2E2',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  errorDismissText: {
    color: '#991B1B',
    fontSize: 11,
    fontWeight: '700',
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 18,
    gap: 10,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#0F172A',
  },
  modalSubtitle: {
    fontSize: 13,
    color: '#475569',
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
    marginTop: 4,
  },
  optionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  optionPill: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  optionPillText: {
    fontSize: 13,
    color: '#475569',
    fontWeight: '600',
  },
  noteInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    padding: 10,
    minHeight: 72,
    textAlignVertical: 'top',
    fontSize: 14,
    color: '#0F172A',
  },
  modalFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 6,
  },
  modalCancelBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
  },
  modalCancelText: {
    color: '#475569',
    fontWeight: '600',
    fontSize: 14,
  },
  modalSaveBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#0F766E',
  },
  modalSaveText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 14,
  },
});

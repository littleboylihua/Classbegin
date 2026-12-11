import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { ScheduleDiffOp, ScheduleDiffOpType, SchedulePlanProposal } from '../services/aiClient';
import { formatMinuteOfDay, WEEKDAY_NAMES } from '../store/useAppStore';

export interface ScheduleDiffModalProps {
  visible: boolean;
  proposal: SchedulePlanProposal | null;
  isApplying?: boolean;
  errorMessage?: string | null;
  onConfirm: (proposal: SchedulePlanProposal) => void | Promise<void>;
  onCancel: () => void;
}

interface DiffVisualMeta {
  label: string;
  badgeBg: string;
  badgeFg: string;
  accentColor: string;
}

function getDiffMeta(op: ScheduleDiffOp): DiffVisualMeta {
  switch (op.op) {
    case 'assign_course':
      if (!op.before) {
        return {
          label: '新增课程',
          badgeBg: '#DCFCE7',
          badgeFg: '#166534',
          accentColor: '#16A34A',
        };
      }
      return {
        label: '调整课程',
        badgeBg: '#DBEAFE',
        badgeFg: '#1D4ED8',
        accentColor: '#2563EB',
      };
    case 'swap_courses':
      return {
        label: '移动/对调',
        badgeBg: '#EDE9FE',
        badgeFg: '#6D28D9',
        accentColor: '#7C3AED',
      };
    case 'clear_slot':
      return {
        label: '清空节次',
        badgeBg: '#FEE2E2',
        badgeFg: '#991B1B',
        accentColor: '#DC2626',
      };
    case 'update_block':
      return {
        label: '时段变更',
        badgeBg: '#FEF3C7',
        badgeFg: '#92400E',
        accentColor: '#D97706',
      };
    case 'batch_duration':
      return {
        label: '批量课时',
        badgeBg: '#FEF3C7',
        badgeFg: '#92400E',
        accentColor: '#D97706',
      };
    case 'clone_template':
      return {
        label: '独立日模板',
        badgeBg: '#CCFBF1',
        badgeFg: '#115E59',
        accentColor: '#0F766E',
      };
    default:
      return {
        label: '课表变更',
        badgeBg: '#F1F5F9',
        badgeFg: '#334155',
        accentColor: '#64748B',
      };
  }
}

function asObj(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function formatTimeWindow(obj: Record<string, unknown> | null): string | null {
  if (!obj) {
    return null;
  }
  const start = obj.start_min;
  const end = obj.end_min;
  if (typeof start === 'number' && typeof end === 'number') {
    return `${formatMinuteOfDay(start)} - ${formatMinuteOfDay(end)}`;
  }
  return null;
}

function formatCourseName(obj: Record<string, unknown> | null): string {
  if (!obj) {
    return '空节';
  }
  const subject = typeof obj.subject === 'string' ? obj.subject : '未命名';
  const sourceRef = typeof obj.source_ref === 'string' && obj.source_ref ? ` (${obj.source_ref})` : '';
  return `${subject}${sourceRef}`;
}

function buildBeforeAfterLine(op: ScheduleDiffOp): { beforeText: string | null; afterText: string | null } {
  const before = op.before;
  const after = op.after;

  switch (op.op as ScheduleDiffOpType) {
    case 'update_block': {
      const bTime = formatTimeWindow(before);
      const aTime = formatTimeWindow(after);
      return {
        beforeText: bTime ? `原时段 ${bTime}` : null,
        afterText: aTime ? `新时段 ${aTime}` : null,
      };
    }
    case 'batch_duration': {
      const bClass = before?.default_class_min;
      const bBreak = before?.default_break_min;
      const aClass = after?.default_class_min;
      const aBreak = after?.default_break_min;
      const slotCount = Array.isArray(after?.slots) ? after.slots.length : 0;
      return {
        beforeText:
          typeof bClass === 'number' && typeof bBreak === 'number'
            ? `原 ${bClass}m 课 / ${bBreak}m 间`
            : null,
        afterText:
          typeof aClass === 'number' && typeof aBreak === 'number'
            ? `新 ${aClass}m 课 / ${aBreak}m 间（联动 ${slotCount} 节）`
            : null,
      };
    }
    case 'clone_template': {
      const bName = typeof before?.template_name === 'string' ? before.template_name : null;
      const aName = typeof after?.template_name === 'string' ? after.template_name : null;
      return {
        beforeText: bName ? `原模板：${bName}` : null,
        afterText: aName ? `新模板：${aName}` : null,
      };
    }
    case 'assign_course': {
      const detail =
        typeof after?.task_detail === 'string' && after.task_detail
          ? ` · ${after.task_detail}`
          : '';
      return {
        beforeText: before ? `原课程：${formatCourseName(before)}` : '原安排：空节',
        afterText: `新课程：${formatCourseName(after)}${detail}`,
      };
    }
    case 'swap_courses': {
      const bA = formatCourseName(asObj(before?.slot_a));
      const bB = formatCourseName(asObj(before?.slot_b));
      const aA = formatCourseName(asObj(after?.slot_a));
      const aB = formatCourseName(asObj(after?.slot_b));
      return {
        beforeText: `调整前：${bA} ⇄ ${bB}`,
        afterText: `调整后：${aA} ⇄ ${aB}`,
      };
    }
    case 'clear_slot': {
      return {
        beforeText: before ? `原课程：${formatCourseName(before)}` : null,
        afterText: '调整后：空节',
      };
    }
    default:
      return {
        beforeText: null,
        afterText: null,
      };
  }
}

/**
 * Preview modal showing AI proposal reasoning, repair badge, and structured diff ops
 * before committing an atomic snapshot-backed write to local SQLite.
 */
export function ScheduleDiffModal({
  visible,
  proposal,
  isApplying = false,
  errorMessage = null,
  onConfirm,
  onCancel,
}: ScheduleDiffModalProps): React.JSX.Element {
  return (
    <Modal
      visible={visible && proposal !== null}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!isApplying) {
          onCancel();
        }
      }}
    >
      <View style={styles.backdrop}>
        <View style={styles.card}>
          {proposal ? (
            <>
              <View style={styles.headerRow}>
                <View style={styles.headerTextWrap}>
                  <Text style={styles.title}>AI 排课变更预览（Dry-Run Diff）</Text>
                  <Text style={styles.subtitle}>
                    确认后将先自动备份当前作息与课表，支持随时一键撤销
                  </Text>
                </View>
                {proposal.repairAttempts > 0 ? (
                  <View style={styles.repairBadge}>
                    <Text style={styles.repairBadgeText}>
                      已自修复 {proposal.repairAttempts} 次
                    </Text>
                  </View>
                ) : null}
              </View>

              <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.bodyContent}>
                <View style={styles.summaryBox}>
                  <Text style={styles.summaryLabel}>方案摘要</Text>
                  <Text style={styles.summaryText}>{proposal.summary}</Text>
                  {proposal.reasoning && proposal.reasoning !== proposal.summary ? (
                    <Text style={styles.reasoningText}>{proposal.reasoning}</Text>
                  ) : null}
                  <Text style={styles.statsHint}>
                    涉及模板 {proposal.proposedState.templates.length} 套 · 共排课{' '}
                    {proposal.proposedState.assignments.length} 节
                    {proposal.referencedSyllabusItemIds.length > 0
                      ? ` · 关联大纲任务 ${proposal.referencedSyllabusItemIds.length} 项`
                      : ''}
                  </Text>
                </View>

                <Text style={styles.sectionTitle}>
                  明细变更（共 {proposal.diffOps.length} 项）
                </Text>

                {proposal.diffOps.length === 0 ? (
                  <View style={styles.emptyDiffCard}>
                    <Text style={styles.emptyDiffText}>
                      该提案将同步更新整体课表状态（无逐项差异条目）。
                    </Text>
                  </View>
                ) : (
                  proposal.diffOps.map((op, index) => {
                    const meta = getDiffMeta(op);
                    const { beforeText, afterText } = buildBeforeAfterLine(op);
                    const locationParts: string[] = [];
                    if (op.dayOfWeek !== null) {
                      locationParts.push(WEEKDAY_NAMES[op.dayOfWeek] ?? `周${op.dayOfWeek}`);
                    }
                    if (op.slotIndex !== null) {
                      locationParts.push(`第${op.slotIndex}节`);
                    }

                    return (
                      <View key={`${op.op}_${index}`} style={styles.diffRow}>
                        <View
                          style={[styles.diffAccent, { backgroundColor: meta.accentColor }]}
                        />
                        <View style={styles.diffBody}>
                          <View style={styles.diffTopRow}>
                            <View style={[styles.opBadge, { backgroundColor: meta.badgeBg }]}>
                              <Text style={[styles.opBadgeText, { color: meta.badgeFg }]}>
                                {meta.label}
                              </Text>
                            </View>
                            {locationParts.length > 0 ? (
                              <Text style={styles.locationText}>{locationParts.join(' · ')}</Text>
                            ) : null}
                          </View>

                          <Text style={styles.diffDesc}>{op.description}</Text>

                          {beforeText ? (
                            <Text style={styles.beforeText}>− {beforeText}</Text>
                          ) : null}
                          {afterText ? (
                            <Text style={styles.afterText}>+ {afterText}</Text>
                          ) : null}
                        </View>
                      </View>
                    );
                  })
                )}
              </ScrollView>

              {errorMessage ? (
                <View style={styles.errorBanner}>
                  <Text style={styles.errorText}>{errorMessage}</Text>
                </View>
              ) : null}

              <View style={styles.footer}>
                <Pressable
                  style={styles.cancelBtn}
                  onPress={onCancel}
                  disabled={isApplying}
                >
                  <Text style={styles.cancelBtnText}>取消</Text>
                </Pressable>
                <Pressable
                  style={[styles.confirmBtn, isApplying && styles.confirmBtnDisabled]}
                  onPress={() => void onConfirm(proposal)}
                  disabled={isApplying}
                >
                  <Text style={styles.confirmBtnText}>
                    {isApplying ? '应用中…' : '确认应用（自动备份可撤销）'}
                  </Text>
                </Pressable>
              </View>
            </>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.52)',
    justifyContent: 'center',
    padding: 16,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 16,
    maxHeight: '86%',
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  headerTextWrap: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: '#0F172A',
  },
  subtitle: {
    fontSize: 12,
    color: '#64748B',
  },
  repairBadge: {
    backgroundColor: '#CCFBF1',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  repairBadgeText: {
    color: '#115E59',
    fontSize: 11,
    fontWeight: '700',
  },
  bodyScroll: {
    maxHeight: 420,
  },
  bodyContent: {
    gap: 10,
    paddingBottom: 4,
  },
  summaryBox: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 12,
    padding: 12,
    gap: 5,
  },
  summaryLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: '#0F766E',
  },
  summaryText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
    lineHeight: 20,
  },
  reasoningText: {
    fontSize: 12,
    color: '#475569',
    lineHeight: 18,
  },
  statsHint: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 2,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
  },
  emptyDiffCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  emptyDiffText: {
    fontSize: 12,
    color: '#64748B',
  },
  diffRow: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 11,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    overflow: 'hidden',
  },
  diffAccent: {
    width: 4,
  },
  diffBody: {
    flex: 1,
    padding: 10,
    gap: 4,
  },
  diffTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  opBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  opBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  locationText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  diffDesc: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0F172A',
    lineHeight: 18,
  },
  beforeText: {
    fontSize: 12,
    color: '#B91C1C',
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    fontVariant: ['tabular-nums'],
  },
  afterText: {
    fontSize: 12,
    color: '#166534',
    backgroundColor: '#F0FDF4',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    fontVariant: ['tabular-nums'],
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 9,
    padding: 10,
  },
  errorText: {
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
  },
  footer: {
    flexDirection: 'row',
    gap: 10,
    paddingTop: 4,
  },
  cancelBtn: {
    flex: 1,
    backgroundColor: '#F1F5F9',
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelBtnText: {
    color: '#475569',
    fontSize: 13,
    fontWeight: '700',
  },
  confirmBtn: {
    flex: 2,
    backgroundColor: '#14332B',
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmBtnDisabled: {
    opacity: 0.6,
  },
  confirmBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
  },
});

import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { recalculateClassDurations, validateTimeBlocks } from '../domain/scheduleEngine';
import {
  BellSoundId,
  BlockType,
  EditScope,
  SectionGroup,
  TimeBlock,
  ValidationViolation,
} from '../domain/types';
import {
  formatMinuteOfDay,
  getIsoWeekday,
  useAppStore,
  WEEKDAY_NAMES,
} from '../store/useAppStore';

const DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];

const SECTION_GROUP_LABEL_MAP: Readonly<Record<SectionGroup, string>> = {
  wakeup: '起床',
  breakfast: '早餐时间',
  morning_read: '早读时间',
  morning_class: '上午课程',
  lunch: '午餐时间',
  nap: '午休',
  afternoon_class: '下午课程',
  dinner: '晚餐',
  evening_study: '晚自习',
  custom: '自定义时段',
};

const SECTION_GROUP_OPTIONS: ReadonlyArray<{ key: SectionGroup; label: string }> = (
  Object.keys(SECTION_GROUP_LABEL_MAP) as SectionGroup[]
).map((key) => ({ key, label: SECTION_GROUP_LABEL_MAP[key] }));

const BELL_SOUND_OPTIONS: ReadonlyArray<{ id: BellSoundId | null; label: string }> = [
  { id: null, label: '静音' },
  { id: 'class_start', label: '上课铃' },
  { id: 'class_end', label: '下课铃' },
  { id: 'prep_bell', label: '预备铃' },
  { id: 'gentle_chime', label: '柔和提示' },
];

const DURATION_PRESETS: ReadonlyArray<{ classMin: number; breakMin: number; label: string }> = [
  { classMin: 40, breakMin: 10, label: '40/10' },
  { classMin: 45, breakMin: 10, label: '45/10' },
  { classMin: 50, breakMin: 10, label: '50/10' },
  { classMin: 60, breakMin: 10, label: '60/10' },
];

function getBellLabel(sound: BellSoundId | null): string {
  return BELL_SOUND_OPTIONS.find((opt) => opt.id === sound)?.label ?? '静音';
}

function parseTimeToMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    return null;
  }
  if (hours < 0 || hours > 24 || minutes < 0 || minutes > 59) {
    return null;
  }
  if (hours === 24 && minutes !== 0) {
    return null;
  }
  return hours * 60 + minutes;
}

function inferSectionGroup(startMin: number, blockType: BlockType): SectionGroup {
  if (blockType === 'routine') {
    return 'custom';
  }
  if (startMin < 720) {
    return 'morning_class';
  }
  if (startMin < 1020) {
    return 'afternoon_class';
  }
  return 'evening_study';
}

function normalizeBlocksForDay(blocks: TimeBlock[], templateId: string): TimeBlock[] {
  const sorted = [...blocks].sort(
    (a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.sortOrder - b.sortOrder,
  );
  let nextSlot = 1;
  return sorted.map((block, index) => {
    if (block.blockType === 'class_slot') {
      const slotIndex = nextSlot;
      nextSlot += 1;
      return {
        ...block,
        templateId,
        sortOrder: index + 1,
        slotIndex,
      };
    }
    return {
      ...block,
      templateId,
      sortOrder: index + 1,
      slotIndex: null,
    };
  });
}

interface BlockFormState {
  mode: 'add' | 'edit';
  editingId: string | null;
  blockType: BlockType;
  sectionGroup: SectionGroup;
  title: string;
  startTimeText: string;
  endTimeText: string;
  startBellSound: BellSoundId | null;
  endBellSound: BellSoundId | null;
}

export interface ScheduleEditorScreenProps {
  embedded?: boolean;
}

/**
 * Full 9-segment and class-slot schedule editor with batch duration cascade,
 * live collision guard, explicit template vs day_only scope prompt, and undo.
 */
export function ScheduleEditorScreen({
  embedded = false,
}: ScheduleEditorScreenProps): React.JSX.Element {
  const templates = useAppStore((s) => s.templates);
  const blocksByTemplateId = useAppStore((s) => s.blocksByTemplateId);
  const weekdayMap = useAppStore((s) => s.weekdayMap);
  const snapshots = useAppStore((s) => s.snapshots);
  const overflowWarnings = useAppStore((s) => s.overflowWarnings);
  const updateBlocksWithScope = useAppStore((s) => s.updateBlocksWithScope);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);
  const clearOverflowWarnings = useAppStore((s) => s.clearOverflowWarnings);

  const [selectedDay, setSelectedDay] = useState<number>(() => getIsoWeekday(new Date()));
  const [draftBlocks, setDraftBlocks] = useState<TimeBlock[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [batchClassMinText, setBatchClassMinText] = useState('50');
  const [batchBreakMinText, setBatchBreakMinText] = useState('10');
  const [batchViolations, setBatchViolations] = useState<ValidationViolation[]>([]);
  const [blockModal, setBlockModal] = useState<BlockFormState | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [scopePromptVisible, setScopePromptVisible] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const activeTemplateId = weekdayMap[selectedDay] ?? '';
  const activeTemplate = useMemo(
    () => templates.find((t) => t.id === activeTemplateId) ?? null,
    [templates, activeTemplateId],
  );

  const sharedDays = useMemo(
    () => DAYS.filter((day) => weekdayMap[day] === activeTemplateId && activeTemplateId !== ''),
    [weekdayMap, activeTemplateId],
  );

  const persistedBlocks = useMemo(() => {
    const raw = activeTemplateId ? (blocksByTemplateId[activeTemplateId] ?? []) : [];
    return normalizeBlocksForDay(raw, activeTemplateId);
  }, [activeTemplateId, blocksByTemplateId]);

  // Sync draft blocks whenever selected day or persisted store data updates.
  useEffect(() => {
    setDraftBlocks(persistedBlocks);
    setIsDirty(false);
    setBatchViolations([]);

    const firstClass = persistedBlocks.find((b) => b.blockType === 'class_slot');
    const inferredClassMin = firstClass
      ? firstClass.endMin - firstClass.startMin
      : (activeTemplate?.defaultClassMin ?? 50);
    setBatchClassMinText(String(inferredClassMin));
    setBatchBreakMinText(String(activeTemplate?.defaultBreakMin ?? 10));
  }, [selectedDay, persistedBlocks, activeTemplate?.defaultClassMin, activeTemplate?.defaultBreakMin]);

  const draftViolations = useMemo(() => validateTimeBlocks(draftBlocks), [draftBlocks]);
  const allViolations = useMemo(
    () => [...batchViolations, ...draftViolations],
    [batchViolations, draftViolations],
  );

  const violatingBlockIds = useMemo(() => {
    const ids = new Set<string>();
    for (const v of allViolations) {
      for (const id of v.blockIds) {
        ids.add(id);
      }
    }
    return ids;
  }, [allViolations]);

  const canSave = isDirty && allViolations.length === 0 && !isSaving && activeTemplateId !== '';

  const applyBatchRecalculation = (classMin: number, breakMin: number) => {
    setStatusMessage(null);
    setErrorBanner(null);
    if (!Number.isInteger(classMin) || !Number.isInteger(breakMin)) {
      setBatchViolations([
        {
          code: 'INVALID_RANGE',
          message: '请输入有效的整数分钟数（如单节 50 分钟、课间 10 分钟）。',
          blockIds: [],
        },
      ]);
      return;
    }

    const result = recalculateClassDurations(draftBlocks, classMin, breakMin);
    if (classMin <= 0 || breakMin < 0) {
      setBatchViolations(result.violations);
      return;
    }

    setBatchViolations([]);
    setDraftBlocks(normalizeBlocksForDay(result.blocks, activeTemplateId));
    setIsDirty(true);
  };

  const handleBatchRecalculatePress = () => {
    const trimmedClass = batchClassMinText.trim();
    const trimmedBreak = batchBreakMinText.trim();
    if (trimmedClass === '' || trimmedBreak === '') {
      setStatusMessage(null);
      setErrorBanner(null);
      setBatchViolations([
        {
          code: 'INVALID_RANGE',
          message: '请先填写单节课时与课间休息分钟数（不能为空）。',
          blockIds: [],
        },
      ]);
      return;
    }
    const classMin = Number(trimmedClass);
    const breakMin = Number(trimmedBreak);
    applyBatchRecalculation(classMin, breakMin);
  };

  const openAddBlockModal = () => {
    const lastBlock = draftBlocks[draftBlocks.length - 1];
    const defaultStart = lastBlock ? Math.min(1410, lastBlock.endMin + 10) : 420;
    const defaultEnd = Math.min(1440, defaultStart + 50);
    const nextSlotNum = draftBlocks.filter((b) => b.blockType === 'class_slot').length + 1;

    setModalError(null);
    setBlockModal({
      mode: 'add',
      editingId: null,
      blockType: 'class_slot',
      sectionGroup: inferSectionGroup(defaultStart, 'class_slot'),
      title: `第${nextSlotNum}节`,
      startTimeText: formatMinuteOfDay(defaultStart),
      endTimeText: formatMinuteOfDay(defaultEnd),
      startBellSound: 'class_start',
      endBellSound: 'class_end',
    });
  };

  const openEditBlockModal = (block: TimeBlock) => {
    setModalError(null);
    setBlockModal({
      mode: 'edit',
      editingId: block.id,
      blockType: block.blockType,
      sectionGroup: block.sectionGroup,
      title: block.title,
      startTimeText: formatMinuteOfDay(block.startMin),
      endTimeText: formatMinuteOfDay(block.endMin),
      startBellSound: block.startBellSound,
      endBellSound: block.endBellSound,
    });
  };

  const handleSaveBlockModal = () => {
    if (!blockModal) {
      return;
    }
    const trimmedTitle = blockModal.title.trim();
    if (trimmedTitle.length === 0) {
      setModalError('请输入时段或课时名称');
      return;
    }
    const startMin = parseTimeToMinutes(blockModal.startTimeText);
    const endMin = parseTimeToMinutes(blockModal.endTimeText);
    if (startMin === null || endMin === null || startMin >= endMin) {
      setModalError('请输入合法的时间区间（HH:MM，且开始时间早于结束时间）');
      return;
    }

    let nextBlocks: TimeBlock[];
    if (blockModal.mode === 'add') {
      const newBlock: TimeBlock = {
        id: `blk_custom_${Date.now()}_${draftBlocks.length + 1}`,
        templateId: activeTemplateId,
        sectionGroup: blockModal.sectionGroup,
        blockType: blockModal.blockType,
        slotIndex: blockModal.blockType === 'class_slot' ? 999 : null,
        title: trimmedTitle,
        startMin,
        endMin,
        sortOrder: draftBlocks.length + 1,
        startBellSound: blockModal.startBellSound,
        endBellSound: blockModal.endBellSound,
      };
      nextBlocks = [...draftBlocks, newBlock];
    } else {
      nextBlocks = draftBlocks.map((b) =>
        b.id === blockModal.editingId
          ? {
              ...b,
              blockType: blockModal.blockType,
              sectionGroup: blockModal.sectionGroup,
              title: trimmedTitle,
              startMin,
              endMin,
              startBellSound: blockModal.startBellSound,
              endBellSound: blockModal.endBellSound,
            }
          : b,
      );
    }

    setBatchViolations([]);
    setDraftBlocks(normalizeBlocksForDay(nextBlocks, activeTemplateId));
    setIsDirty(true);
    setStatusMessage(null);
    setBlockModal(null);
  };

  const handleDeleteBlock = (blockId: string) => {
    const remaining = draftBlocks.filter((b) => b.id !== blockId);
    setBatchViolations([]);
    setDraftBlocks(normalizeBlocksForDay(remaining, activeTemplateId));
    setIsDirty(true);
    setStatusMessage(null);
  };

  const commitSaveWithScope = async (scope: EditScope) => {
    if (isSaving || allViolations.length > 0 || activeTemplateId === '') {
      return;
    }
    setScopePromptVisible(false);
    setIsSaving(true);
    setStatusMessage(null);
    setErrorBanner(null);
    try {
      const normalized = normalizeBlocksForDay(draftBlocks, activeTemplateId);
      const reason = `编辑${WEEKDAY_NAMES[selectedDay]}作息 (${scope})`;
      await updateBlocksWithScope(selectedDay, normalized, scope, reason);
      setIsDirty(false);
      setStatusMessage(
        scope === 'day_only'
          ? `已为${WEEKDAY_NAMES[selectedDay]}创建独立作息副本并更新 48 小时铃声队列`
          : '已同步更新作息模板并刷新 48 小时铃声队列',
      );
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setErrorBanner(`保存作息失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const handlePressSave = () => {
    if (!canSave) {
      return;
    }
    if (sharedDays.length > 1) {
      setScopePromptVisible(true);
    } else {
      void commitSaveWithScope('template');
    }
  };

  const handleResetDraft = () => {
    setDraftBlocks(persistedBlocks);
    setBatchViolations([]);
    setIsDirty(false);
    setErrorBanner(null);
    setStatusMessage('已还原为当前已保存的作息配置');
  };

  const handleUndo = async () => {
    if (isSaving || snapshots.length === 0) {
      return;
    }
    setIsSaving(true);
    setStatusMessage(null);
    setErrorBanner(null);
    try {
      const restored = await undoLastSnapshot();
      if (restored) {
        setIsDirty(false);
        setBatchViolations([]);
        setStatusMessage('已撤销上次修改并恢复 48 小时铃声队列');
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setErrorBanner(`撤销上次修改失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const content = (
    <>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text style={styles.pageTitle}>作息与时段自定义</Text>
            <Text style={styles.pageSubtitle}>
              支持增删 9 大作息段与课时槽，自动校验冲突并支持一键撤销
            </Text>
          </View>
          {snapshots.length > 0 ? (
            <Pressable
              style={[styles.undoBtn, isSaving && styles.disabledBtn]}
              onPress={() => void handleUndo()}
              disabled={isSaving}
            >
              <Text style={styles.undoBtnText}>撤销上次修改</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Mon-Sun day selector */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.dayTabsRow}
        >
          {DAYS.map((day) => {
            const active = selectedDay === day;
            const tplId = weekdayMap[day];
            const slotCount = (tplId ? (blocksByTemplateId[tplId] ?? []) : []).filter(
              (b) => b.blockType === 'class_slot',
            ).length;
            return (
              <Pressable
                key={day}
                style={[styles.dayTab, active && styles.dayTabActive]}
                onPress={() => {
                  setSelectedDay(day);
                  setStatusMessage(null);
                  setErrorBanner(null);
                }}
              >
                <Text style={[styles.dayTabLabel, active && styles.dayTabLabelActive]}>
                  {WEEKDAY_NAMES[day]}
                </Text>
                <Text style={[styles.dayTabMeta, active && styles.dayTabMetaActive]}>
                  {slotCount}节
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {/* Template sharing indicator */}
        <View style={styles.templateCard}>
          <Text style={styles.templateName}>
            当前使用模板：{activeTemplate?.name ?? '未绑定模板'}
          </Text>
          <Text style={styles.templateShareInfo}>
            {sharedDays.length > 1
              ? `共 ${sharedDays.length} 天共用此模板（${sharedDays.map((d) => WEEKDAY_NAMES[d]).join('、')}）`
              : `仅 ${WEEKDAY_NAMES[selectedDay]} 独立使用`}
          </Text>
        </View>

        {/* Overflow assignment notice */}
        {overflowWarnings.length > 0 ? (
          <View style={styles.overflowBanner}>
            <View style={styles.overflowTextWrap}>
              <Text style={styles.overflowTitle}>
                课时减少提醒：以下高节次课程已暂存保留（未删除）
              </Text>
              <Text style={styles.overflowBody}>
                {overflowWarnings
                  .map((w) => `${WEEKDAY_NAMES[w.dayOfWeek]}第${w.slotIndex}节 ${w.subject}`)
                  .join('、')}
              </Text>
            </View>
            <Pressable style={styles.overflowDismissBtn} onPress={clearOverflowWarnings}>
              <Text style={styles.overflowDismissText}>知道了</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Error feedback */}
        {errorBanner ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{errorBanner}</Text>
            <Pressable style={styles.errorDismissBtn} onPress={() => setErrorBanner(null)}>
              <Text style={styles.errorDismissText}>关闭</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Status feedback */}
        {statusMessage ? (
          <View style={styles.statusBanner}>
            <Text style={styles.statusBannerText}>{statusMessage}</Text>
          </View>
        ) : null}

        {/* Batch duration controls */}
        <View style={styles.batchCard}>
          <Text style={styles.sectionTitle}>批量调整单节与课间时长</Text>
          <Text style={styles.batchHint}>
            锚定各时段首节课开始时间，顺延重排上午/下午/晚自习课时并实时检测冲突
          </Text>

          <View style={styles.presetRow}>
            {DURATION_PRESETS.map((preset) => (
              <Pressable
                key={preset.label}
                style={styles.presetChip}
                onPress={() => {
                  setBatchClassMinText(String(preset.classMin));
                  setBatchBreakMinText(String(preset.breakMin));
                  applyBatchRecalculation(preset.classMin, preset.breakMin);
                }}
              >
                <Text style={styles.presetChipText}>{preset.label} 分钟</Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.batchInputRow}>
            <View style={styles.batchField}>
              <Text style={styles.fieldLabel}>单节课时（分）</Text>
              <TextInput
                style={styles.numberInput}
                value={batchClassMinText}
                onChangeText={setBatchClassMinText}
                keyboardType="number-pad"
                placeholder="50"
                placeholderTextColor="#94A3B8"
              />
            </View>
            <View style={styles.batchField}>
              <Text style={styles.fieldLabel}>课间休息（分）</Text>
              <TextInput
                style={styles.numberInput}
                value={batchBreakMinText}
                onChangeText={setBatchBreakMinText}
                keyboardType="number-pad"
                placeholder="10"
                placeholderTextColor="#94A3B8"
              />
            </View>
            <Pressable style={styles.recalcBtn} onPress={handleBatchRecalculatePress}>
              <Text style={styles.recalcBtnText}>重算课时</Text>
            </Pressable>
          </View>
        </View>

        {/* Live collision / range violation banner */}
        {allViolations.length > 0 ? (
          <View style={styles.violationBanner}>
            <Text style={styles.violationTitle}>
              检测到时间冲突或非法区间（已阻止保存，请调整后再保存）
            </Text>
            {allViolations.map((v, idx) => (
              <Text key={`${v.code}_${idx}`} style={styles.violationItem}>
                • [{v.code}] {v.message}
              </Text>
            ))}
          </View>
        ) : null}

        {/* Segment & slot list */}
        <View style={styles.listHeader}>
          <Text style={styles.sectionTitle}>
            当日作息明细（共 {draftBlocks.length} 项，
            {draftBlocks.filter((b) => b.blockType === 'class_slot').length} 课时）
          </Text>
          <Pressable style={styles.addBlockBtn} onPress={openAddBlockModal}>
            <Text style={styles.addBlockBtnText}>+ 添加时段/课时</Text>
          </Pressable>
        </View>

        {draftBlocks.map((block) => {
          const isClass = block.blockType === 'class_slot';
          const hasViolation = violatingBlockIds.has(block.id);
          const duration = block.endMin - block.startMin;

          return (
            <View
              key={block.id}
              style={[styles.blockCard, hasViolation && styles.blockCardViolation]}
            >
              <View style={styles.blockTopRow}>
                <View style={styles.blockBadges}>
                  <View style={[styles.typeBadge, isClass ? styles.classBadge : styles.routineBadge]}>
                    <Text
                      style={[
                        styles.typeBadgeText,
                        isClass ? styles.classBadgeText : styles.routineBadgeText,
                      ]}
                    >
                      {isClass ? `第${block.slotIndex ?? '?'}节` : '日常作息'}
                    </Text>
                  </View>
                  <View style={styles.groupBadge}>
                    <Text style={styles.groupBadgeText}>
                      {SECTION_GROUP_LABEL_MAP[block.sectionGroup]}
                    </Text>
                  </View>
                </View>

                <Text style={styles.blockTime}>
                  {formatMinuteOfDay(block.startMin)} - {formatMinuteOfDay(block.endMin)} ({duration}m)
                </Text>
              </View>

              <View style={styles.blockMidRow}>
                <View style={styles.blockTitleWrap}>
                  <Text style={styles.blockTitle}>{block.title}</Text>
                  <Text style={styles.bellMeta}>
                    开始铃：{getBellLabel(block.startBellSound)} · 结束铃：
                    {getBellLabel(block.endBellSound)}
                  </Text>
                </View>

                <View style={styles.blockActions}>
                  <Pressable
                    style={styles.editRowBtn}
                    onPress={() => openEditBlockModal(block)}
                  >
                    <Text style={styles.editRowBtnText}>编辑</Text>
                  </Pressable>
                  <Pressable
                    style={styles.deleteRowBtn}
                    onPress={() => handleDeleteBlock(block.id)}
                  >
                    <Text style={styles.deleteRowBtnText}>删除</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          );
        })}

        {/* Save / Reset footer */}
        <View style={styles.footerBar}>
          {isDirty ? (
            <Pressable style={styles.resetBtn} onPress={handleResetDraft} disabled={isSaving}>
              <Text style={styles.resetBtnText}>放弃草稿</Text>
            </Pressable>
          ) : null}
          <Pressable
            style={[styles.saveBtn, !canSave && styles.saveBtnDisabled]}
            onPress={handlePressSave}
            disabled={!canSave}
          >
            <Text style={styles.saveBtnText}>
              {isSaving
                ? '保存中…'
                : allViolations.length > 0
                  ? '存在时间冲突，请先修复'
                  : isDirty
                    ? '保存作息修改'
                    : '当前已保存'}
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      {/* Add / Edit time block modal */}
      <Modal
        visible={blockModal !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setBlockModal(null)}
      >
        <View style={styles.modalBackdrop}>
          <ScrollView contentContainerStyle={styles.modalScrollCenter}>
            <View style={styles.modalCard}>
              <Text style={styles.modalTitle}>
                {blockModal?.mode === 'add' ? '新增作息时段 / 课时槽' : '编辑作息时段'}
              </Text>

              {blockModal ? (
                <>
                  <Text style={styles.modalLabel}>时段类型</Text>
                  <View style={styles.chipRow}>
                    {(
                      [
                        { key: 'class_slot', label: '学习课时槽' },
                        { key: 'routine', label: '生活/日常时段' },
                      ] as const
                    ).map((opt) => {
                      const active = blockModal.blockType === opt.key;
                      return (
                        <Pressable
                          key={opt.key}
                          style={[styles.choiceChip, active && styles.choiceChipActive]}
                          onPress={() => {
                            const parsedStart = parseTimeToMinutes(blockModal.startTimeText) ?? 420;
                            const nextGroup =
                              blockModal.mode === 'add'
                                ? inferSectionGroup(parsedStart, opt.key)
                                : blockModal.sectionGroup;
                            setBlockModal({
                              ...blockModal,
                              blockType: opt.key,
                              sectionGroup: nextGroup,
                              startBellSound:
                                opt.key === 'class_slot' ? 'class_start' : blockModal.startBellSound,
                              endBellSound:
                                opt.key === 'class_slot' ? 'class_end' : blockModal.endBellSound,
                            });
                          }}
                        >
                          <Text
                            style={[styles.choiceChipText, active && styles.choiceChipTextActive]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <Text style={styles.modalLabel}>所属 9 大时段分类</Text>
                  <View style={styles.chipRow}>
                    {SECTION_GROUP_OPTIONS.map((opt) => {
                      const active = blockModal.sectionGroup === opt.key;
                      return (
                        <Pressable
                          key={opt.key}
                          style={[styles.choiceChip, active && styles.choiceChipActive]}
                          onPress={() => setBlockModal({ ...blockModal, sectionGroup: opt.key })}
                        >
                          <Text
                            style={[styles.choiceChipText, active && styles.choiceChipTextActive]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <Text style={styles.modalLabel}>名称 *</Text>
                  <TextInput
                    style={styles.modalInput}
                    value={blockModal.title}
                    onChangeText={(text) => setBlockModal({ ...blockModal, title: text })}
                    placeholder="例如：第1节 / 早读时间 / 午休"
                    placeholderTextColor="#94A3B8"
                  />

                  <View style={styles.timeInputsRow}>
                    <View style={styles.timeField}>
                      <Text style={styles.modalLabel}>开始时间 (HH:MM)</Text>
                      <TextInput
                        style={styles.modalInput}
                        value={blockModal.startTimeText}
                        onChangeText={(text) =>
                          setBlockModal({ ...blockModal, startTimeText: text })
                        }
                        placeholder="08:30"
                        placeholderTextColor="#94A3B8"
                      />
                    </View>
                    <View style={styles.timeField}>
                      <Text style={styles.modalLabel}>结束时间 (HH:MM)</Text>
                      <TextInput
                        style={styles.modalInput}
                        value={blockModal.endTimeText}
                        onChangeText={(text) => setBlockModal({ ...blockModal, endTimeText: text })}
                        placeholder="09:20"
                        placeholderTextColor="#94A3B8"
                      />
                    </View>
                  </View>

                  {(
                    [
                      { label: '开始铃声', field: 'startBellSound' },
                      { label: '结束铃声', field: 'endBellSound' },
                    ] as const
                  ).map(({ label, field }) => (
                    <View key={field}>
                      <Text style={styles.modalLabel}>{label}</Text>
                      <View style={styles.chipRow}>
                        {BELL_SOUND_OPTIONS.map((opt) => {
                          const active = blockModal[field] === opt.id;
                          return (
                            <Pressable
                              key={`${field}_${opt.id ?? 'none'}`}
                              style={[styles.choiceChip, active && styles.choiceChipActive]}
                              onPress={() => setBlockModal({ ...blockModal, [field]: opt.id })}
                            >
                              <Text
                                style={[
                                  styles.choiceChipText,
                                  active && styles.choiceChipTextActive,
                                ]}
                              >
                                {opt.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  ))}

                  {modalError ? <Text style={styles.modalError}>{modalError}</Text> : null}

                  <View style={styles.modalFooter}>
                    <Pressable style={styles.modalCancelBtn} onPress={() => setBlockModal(null)}>
                      <Text style={styles.modalCancelText}>取消</Text>
                    </Pressable>
                    <Pressable style={styles.modalConfirmBtn} onPress={handleSaveBlockModal}>
                      <Text style={styles.modalConfirmText}>确认放入草稿</Text>
                    </Pressable>
                  </View>
                </>
              ) : null}
            </View>
          </ScrollView>
        </View>
      </Modal>

      {/* Shared template scope prompt modal */}
      <Modal
        visible={scopePromptVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setScopePromptVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.scopeCard}>
            <Text style={styles.modalTitle}>选择作息修改生效范围</Text>
            <Text style={styles.scopeSubtitle}>
              当前模板「{activeTemplate?.name}」由 {sharedDays.length} 天共用（
              {sharedDays.map((d) => WEEKDAY_NAMES[d]).join('、')}）。请选择本次修改的作用域：
            </Text>

            <Pressable
              style={styles.scopeOptionPrimary}
              onPress={() => void commitSaveWithScope('template')}
            >
              <Text style={styles.scopeOptionTitle}>
                应用到所有共用此模板的星期 (template)
              </Text>
              <Text style={styles.scopeOptionDesc}>
                同步更新 {sharedDays.map((d) => WEEKDAY_NAMES[d]).join('、')} 的作息时间与铃声队列
              </Text>
            </Pressable>

            <Pressable
              style={styles.scopeOptionSecondary}
              onPress={() => void commitSaveWithScope('day_only')}
            >
              <Text style={styles.scopeOptionSecondaryTitle}>
                仅修改当天（自动创建独立副本 day_only）
              </Text>
              <Text style={styles.scopeOptionSecondaryDesc}>
                仅复制为「{WEEKDAY_NAMES[selectedDay]}自定义」模板，不改动其他星期
              </Text>
            </Pressable>

            <Pressable
              style={styles.scopeCancelBtn}
              onPress={() => setScopePromptVisible(false)}
            >
              <Text style={styles.scopeCancelText}>返回继续编辑</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );

  if (embedded) {
    return <View style={styles.safeArea}>{content}</View>;
  }

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      {content}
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
    paddingBottom: 36,
    gap: 12,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 10,
  },
  headerText: {
    flex: 1,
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
    lineHeight: 17,
  },
  undoBtn: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#F59E0B',
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 10,
  },
  undoBtnText: {
    color: '#92400E',
    fontSize: 12,
    fontWeight: '700',
  },
  disabledBtn: {
    opacity: 0.5,
  },
  dayTabsRow: {
    gap: 8,
    paddingVertical: 2,
  },
  dayTab: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 8,
    alignItems: 'center',
    minWidth: 56,
  },
  dayTabActive: {
    backgroundColor: '#14332B',
    borderColor: '#14332B',
  },
  dayTabLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
  },
  dayTabLabelActive: {
    color: '#F8FAFC',
  },
  dayTabMeta: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 1,
  },
  dayTabMetaActive: {
    color: '#A7F3D0',
  },
  templateCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 12,
    gap: 3,
  },
  templateName: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  templateShareInfo: {
    fontSize: 12,
    color: '#475569',
  },
  overflowBanner: {
    backgroundColor: '#FFFBEB',
    borderColor: '#F59E0B',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  overflowTextWrap: {
    flex: 1,
  },
  overflowTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#92400E',
  },
  overflowBody: {
    fontSize: 12,
    color: '#B45309',
    marginTop: 2,
  },
  overflowDismissBtn: {
    backgroundColor: '#F59E0B',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  overflowDismissText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  statusBanner: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#6EE7B7',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  statusBannerText: {
    color: '#065F46',
    fontSize: 12,
    fontWeight: '600',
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
  batchCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 14,
    gap: 10,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
  },
  batchHint: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 17,
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  presetChip: {
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  presetChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
  },
  batchInputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 10,
  },
  batchField: {
    flex: 1,
    gap: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: '#475569',
  },
  numberInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  recalcBtn: {
    backgroundColor: '#0F766E',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 9,
  },
  recalcBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  violationBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#EF4444',
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  violationTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#991B1B',
  },
  violationItem: {
    fontSize: 12,
    color: '#B91C1C',
    lineHeight: 17,
  },
  listHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  addBlockBtn: {
    backgroundColor: '#14332B',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
  },
  addBlockBtnText: {
    color: '#F8FAFC',
    fontSize: 12,
    fontWeight: '700',
  },
  blockCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 12,
    gap: 8,
  },
  blockCardViolation: {
    borderColor: '#EF4444',
    borderWidth: 1.5,
    backgroundColor: '#FFF5F5',
  },
  blockTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  blockBadges: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  typeBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  classBadge: {
    backgroundColor: '#CCFBF1',
  },
  routineBadge: {
    backgroundColor: '#E2E8F0',
  },
  typeBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  classBadgeText: {
    color: '#0F766E',
  },
  routineBadgeText: {
    color: '#475569',
  },
  groupBadge: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  groupBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#334155',
  },
  blockTime: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
    fontVariant: ['tabular-nums'],
  },
  blockMidRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  blockTitleWrap: {
    flex: 1,
    gap: 2,
  },
  blockTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
  },
  bellMeta: {
    fontSize: 11,
    color: '#64748B',
  },
  blockActions: {
    flexDirection: 'row',
    gap: 6,
  },
  editRowBtn: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  editRowBtnText: {
    color: '#0F172A',
    fontSize: 12,
    fontWeight: '600',
  },
  deleteRowBtn: {
    backgroundColor: '#FEE2E2',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  deleteRowBtnText: {
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
  },
  footerBar: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 6,
  },
  resetBtn: {
    backgroundColor: '#E2E8F0',
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderRadius: 12,
    justifyContent: 'center',
  },
  resetBtnText: {
    color: '#334155',
    fontSize: 14,
    fontWeight: '700',
  },
  saveBtn: {
    flex: 1,
    backgroundColor: '#14332B',
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveBtnDisabled: {
    backgroundColor: '#94A3B8',
  },
  saveBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    padding: 16,
  },
  modalScrollCenter: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 18,
    gap: 8,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#0F172A',
  },
  modalLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
    marginTop: 4,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  choiceChip: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  choiceChipActive: {
    backgroundColor: '#14332B',
    borderColor: '#14332B',
  },
  choiceChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
  },
  choiceChipTextActive: {
    color: '#FFFFFF',
  },
  modalInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
    color: '#0F172A',
  },
  timeInputsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  timeField: {
    flex: 1,
  },
  modalError: {
    color: '#DC2626',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 4,
  },
  modalFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 10,
  },
  modalCancelBtn: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
  },
  modalCancelText: {
    color: '#475569',
    fontSize: 13,
    fontWeight: '600',
  },
  modalConfirmBtn: {
    backgroundColor: '#0F766E',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
  },
  modalConfirmText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  scopeCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 18,
    gap: 12,
  },
  scopeSubtitle: {
    fontSize: 13,
    color: '#475569',
    lineHeight: 19,
  },
  scopeOptionPrimary: {
    backgroundColor: '#14332B',
    borderRadius: 12,
    padding: 14,
    gap: 4,
  },
  scopeOptionTitle: {
    color: '#F8FAFC',
    fontSize: 14,
    fontWeight: '700',
  },
  scopeOptionDesc: {
    color: '#A7F3D0',
    fontSize: 12,
    lineHeight: 17,
  },
  scopeOptionSecondary: {
    backgroundColor: '#F0FDFA',
    borderWidth: 1.5,
    borderColor: '#0F766E',
    borderRadius: 12,
    padding: 14,
    gap: 4,
  },
  scopeOptionSecondaryTitle: {
    color: '#0F766E',
    fontSize: 14,
    fontWeight: '700',
  },
  scopeOptionSecondaryDesc: {
    color: '#115E59',
    fontSize: 12,
    lineHeight: 17,
  },
  scopeCancelBtn: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  scopeCancelText: {
    color: '#64748B',
    fontSize: 13,
    fontWeight: '600',
  },
});

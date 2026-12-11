import React, { useMemo, useState } from 'react';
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
import { TimeBlock, WeeklyAssignment } from '../domain/types';
import {
  formatMinuteOfDay,
  getIsoWeekday,
  useAppStore,
  WEEKDAY_NAMES,
} from '../store/useAppStore';

const DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];

const COLOR_SWATCHES: readonly string[] = [
  '#2563EB',
  '#0F766E',
  '#16A34A',
  '#D97706',
  '#DC2626',
  '#7C3AED',
  '#DB2777',
  '#475569',
];

interface EditorTarget {
  dayOfWeek: number;
  slotIndex: number;
  blockTitle: string;
  timeRange: string;
  existing: WeeklyAssignment | null;
}

export function TimetableScreen(): React.JSX.Element {
  const templates = useAppStore((s) => s.templates);
  const blocksByTemplateId = useAppStore((s) => s.blocksByTemplateId);
  const weekdayMap = useAppStore((s) => s.weekdayMap);
  const assignments = useAppStore((s) => s.assignments);
  const overflowWarnings = useAppStore((s) => s.overflowWarnings);
  const upsertCourse = useAppStore((s) => s.upsertCourse);
  const deleteCourse = useAppStore((s) => s.deleteCourse);
  const clearOverflowWarnings = useAppStore((s) => s.clearOverflowWarnings);

  const [selectedDay, setSelectedDay] = useState<number>(() => getIsoWeekday(new Date()));
  const [viewMode, setViewMode] = useState<'day' | 'week'>('day');
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  const [subjectInput, setSubjectInput] = useState('');
  const [taskInput, setTaskInput] = useState('');
  const [selectedColor, setSelectedColor] = useState<string>(COLOR_SWATCHES[0]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [reassignTarget, setReassignTarget] = useState<WeeklyAssignment | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const assignmentIndex = useMemo(() => {
    const map = new Map<string, WeeklyAssignment>();
    for (const item of assignments) {
      map.set(`${item.dayOfWeek}:${item.slotIndex}`, item);
    }
    return map;
  }, [assignments]);

  const classSlotsByDay = useMemo(() => {
    const result: Record<number, TimeBlock[]> = {};
    for (const day of DAYS) {
      const tplId = weekdayMap[day];
      const blocks = tplId ? (blocksByTemplateId[tplId] ?? []) : [];
      result[day] = blocks
        .filter((b) => b.blockType === 'class_slot' && b.slotIndex !== null)
        .sort((a, b) => (a.slotIndex ?? 0) - (b.slotIndex ?? 0) || a.startMin - b.startMin);
    }
    return result;
  }, [weekdayMap, blocksByTemplateId]);

  const allSlotNumbers = useMemo(() => {
    const slotSet = new Set<number>();
    for (const day of DAYS) {
      for (const slot of classSlotsByDay[day] ?? []) {
        if (slot.slotIndex !== null) {
          slotSet.add(slot.slotIndex);
        }
      }
    }
    return Array.from(slotSet).sort((a, b) => a - b);
  }, [classSlotsByDay]);

  const selectedDayTemplate = useMemo(() => {
    const tplId = weekdayMap[selectedDay];
    return templates.find((t) => t.id === tplId) ?? null;
  }, [templates, weekdayMap, selectedDay]);

  const selectedDaySlots = classSlotsByDay[selectedDay] ?? [];

  const { activeAssignmentsByDay, overflowAssignmentsByDay } = useMemo(() => {
    const validByDay: Record<number, Set<number>> = {};
    const activeMap: Record<number, WeeklyAssignment[]> = {};
    const overflowMap: Record<number, WeeklyAssignment[]> = {};

    for (const day of DAYS) {
      const slotSet = new Set<number>();
      for (const slot of classSlotsByDay[day] ?? []) {
        if (slot.slotIndex !== null) {
          slotSet.add(slot.slotIndex);
        }
      }
      validByDay[day] = slotSet;
      activeMap[day] = [];
      overflowMap[day] = [];
    }

    for (const item of assignments) {
      const day = item.dayOfWeek;
      if (!validByDay[day]) {
        continue;
      }
      if (validByDay[day].has(item.slotIndex)) {
        activeMap[day].push(item);
      } else {
        overflowMap[day].push(item);
      }
    }

    for (const day of DAYS) {
      activeMap[day].sort((a, b) => a.slotIndex - b.slotIndex);
      overflowMap[day].sort((a, b) => a.slotIndex - b.slotIndex);
    }

    return {
      activeAssignmentsByDay: activeMap,
      overflowAssignmentsByDay: overflowMap,
    };
  }, [assignments, classSlotsByDay]);

  const activeAssignmentsForDay = activeAssignmentsByDay[selectedDay] ?? [];
  const overflowAssignmentsForDay = overflowAssignmentsByDay[selectedDay] ?? [];

  const openSlotsForSelectedDay = useMemo(
    () =>
      selectedDaySlots.filter(
        (b) => b.slotIndex !== null && !assignmentIndex.has(`${selectedDay}:${b.slotIndex}`),
      ),
    [selectedDaySlots, assignmentIndex, selectedDay],
  );

  const openSlotEditor = (dayOfWeek: number, block: TimeBlock) => {
    if (block.slotIndex === null) {
      return;
    }
    const existing = assignmentIndex.get(`${dayOfWeek}:${block.slotIndex}`) ?? null;
    setSubjectInput(existing?.subject ?? '');
    setTaskInput(existing?.taskDetail ?? '');
    setSelectedColor(existing?.colorHex ?? COLOR_SWATCHES[0]);
    setValidationError(null);
    setModalError(null);
    setEditorTarget({
      dayOfWeek,
      slotIndex: block.slotIndex,
      blockTitle: block.title,
      timeRange: `${formatMinuteOfDay(block.startMin)} - ${formatMinuteOfDay(block.endMin)}`,
      existing,
    });
  };

  const handleSaveCourse = async () => {
    if (!editorTarget || isSaving) {
      return;
    }
    const trimmedSubject = subjectInput.trim();
    if (trimmedSubject.length === 0) {
      setValidationError('请输入科目名称');
      return;
    }

    setModalError(null);
    setErrorBanner(null);
    setIsSaving(true);
    try {
      const trimmedTask = taskInput.trim();
      const { dayOfWeek, slotIndex, existing } = editorTarget;
      await upsertCourse({
        id: existing?.id ?? `asg_d${dayOfWeek}_s${slotIndex}_${Date.now()}`,
        dayOfWeek,
        slotIndex,
        subject: trimmedSubject,
        taskDetail: trimmedTask.length > 0 ? trimmedTask : null,
        syllabusItemId: existing?.syllabusItemId ?? null,
        sourceRef: existing?.sourceRef ?? null,
        colorHex: selectedColor,
      });
      setEditorTarget(null);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setModalError(`保存课程失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteCourse = async () => {
    if (!editorTarget || !editorTarget.existing || isSaving) {
      return;
    }
    setModalError(null);
    setErrorBanner(null);
    setIsSaving(true);
    try {
      await deleteCourse(editorTarget.dayOfWeek, editorTarget.slotIndex);
      setEditorTarget(null);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setModalError(`清空课程失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteOverflow = async (overflow: WeeklyAssignment) => {
    if (isSaving) {
      return;
    }
    setErrorBanner(null);
    setIsSaving(true);
    try {
      await deleteCourse(overflow.dayOfWeek, overflow.slotIndex);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setErrorBanner(`删除暂存课程失败，请重试（${detail}）`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleReassignOverflow = async (overflow: WeeklyAssignment, targetSlotIndex: number) => {
    if (isSaving) {
      return;
    }
    setErrorBanner(null);
    setIsSaving(true);
    try {
      await upsertCourse({
        id: `asg_d${overflow.dayOfWeek}_s${targetSlotIndex}_${Date.now()}`,
        dayOfWeek: overflow.dayOfWeek,
        slotIndex: targetSlotIndex,
        subject: overflow.subject,
        taskDetail: overflow.taskDetail,
        syllabusItemId: overflow.syllabusItemId,
        sourceRef: overflow.sourceRef,
        colorHex: overflow.colorHex,
      });
      await deleteCourse(overflow.dayOfWeek, overflow.slotIndex);
      setReassignTarget(null);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setErrorBanner(`移入空节次失败，请重试（${detail}）`);
      setReassignTarget(null);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <View style={styles.header}>
        <View>
          <Text style={styles.pageTitle}>周课表</Text>
          <Text style={styles.pageSubtitle}>固定周一至周日循环 · 点击课时格子编辑</Text>
        </View>
        <View style={styles.modeSwitch}>
          <Pressable
            style={[styles.modeBtn, viewMode === 'day' && styles.modeBtnActive]}
            onPress={() => setViewMode('day')}
          >
            <Text style={[styles.modeBtnText, viewMode === 'day' && styles.modeBtnTextActive]}>
              单日
            </Text>
          </Pressable>
          <Pressable
            style={[styles.modeBtn, viewMode === 'week' && styles.modeBtnActive]}
            onPress={() => setViewMode('week')}
          >
            <Text style={[styles.modeBtnText, viewMode === 'week' && styles.modeBtnTextActive]}>
              周网格
            </Text>
          </Pressable>
        </View>
      </View>

      {errorBanner ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{errorBanner}</Text>
          <Pressable style={styles.errorDismissBtn} onPress={() => setErrorBanner(null)}>
            <Text style={styles.errorDismissText}>关闭</Text>
          </Pressable>
        </View>
      ) : null}

      {overflowWarnings.length > 0 ? (
        <View style={styles.overflowBanner}>
          <View style={styles.overflowTextWrap}>
            <Text style={styles.overflowTitle}>检测到超出当前课时数的课程（已保留未删）</Text>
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

      {viewMode === 'day' ? (
        <View style={styles.body}>
          {/* Mon-Sun day switcher */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.dayTabsRow}
            style={styles.dayTabsScroll}
          >
            {DAYS.map((day) => {
              const active = selectedDay === day;
              const activeCount = (activeAssignmentsByDay[day] ?? []).length;
              const overflowCount = (overflowAssignmentsByDay[day] ?? []).length;
              return (
                <Pressable
                  key={day}
                  style={[styles.dayTab, active && styles.dayTabActive]}
                  onPress={() => setSelectedDay(day)}
                >
                  <Text style={[styles.dayTabLabel, active && styles.dayTabLabelActive]}>
                    {WEEKDAY_NAMES[day]}
                  </Text>
                  <Text style={[styles.dayTabCount, active && styles.dayTabCountActive]}>
                    {activeCount}课
                  </Text>
                  {overflowCount > 0 ? (
                    <View style={styles.dayOverflowBadge}>
                      <Text style={styles.dayOverflowBadgeText}>+{overflowCount}溢出</Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={styles.templateInfoBar}>
            <Text style={styles.templateInfoText}>
              {WEEKDAY_NAMES[selectedDay]}作息模板：{selectedDayTemplate?.name ?? '未绑定'}（共{' '}
              {selectedDaySlots.length} 节 · 已排 {activeAssignmentsForDay.length} 课
              {overflowAssignmentsForDay.length > 0
                ? ` · 暂存溢出 ${overflowAssignmentsForDay.length} 节`
                : ''}
              ）
            </Text>
          </View>

          <ScrollView contentContainerStyle={styles.daySlotsList}>
            {selectedDaySlots.length === 0 ? (
              <View style={styles.emptySlotsCard}>
                <Text style={styles.emptySlotsText}>
                  {WEEKDAY_NAMES[selectedDay]}暂未配置课时槽，可在「作息与统计」页面添加课时。
                </Text>
              </View>
            ) : null}
            {selectedDaySlots.map((block) => {
              const slotIndex = block.slotIndex ?? 0;
              const assignment = assignmentIndex.get(`${selectedDay}:${slotIndex}`);
              const accent = assignment?.colorHex ?? '#CBD5E1';

              return (
                <Pressable
                  key={block.id}
                  style={styles.slotCard}
                  onPress={() => openSlotEditor(selectedDay, block)}
                >
                  <View style={[styles.slotAccentBar, { backgroundColor: accent }]} />
                  <View style={styles.slotMain}>
                    <View style={styles.slotHeaderRow}>
                      <Text style={styles.slotBadgeText}>{block.title}</Text>
                      <Text style={styles.slotTimeText}>
                        {formatMinuteOfDay(block.startMin)} - {formatMinuteOfDay(block.endMin)}
                      </Text>
                    </View>
                    {assignment ? (
                      <>
                        <Text style={styles.slotSubject}>{assignment.subject}</Text>
                        {assignment.taskDetail ? (
                          <Text style={styles.slotTask} numberOfLines={2}>
                            {assignment.taskDetail}
                          </Text>
                        ) : null}
                        {assignment.sourceRef ? (
                          <View style={styles.sourceRefChip}>
                            <Text style={styles.sourceRefChipText} numberOfLines={1}>
                              出处：{assignment.sourceRef}
                            </Text>
                          </View>
                        ) : null}
                      </>
                    ) : (
                      <Text style={styles.slotEmptyHint}>点击安排科目与学习任务…</Text>
                    )}
                  </View>
                </Pressable>
              );
            })}

            {overflowAssignmentsForDay.length > 0 ? (
              <View style={styles.overflowListCard}>
                <View style={styles.overflowListHeader}>
                  <Text style={styles.overflowListTitle}>暂存溢出列表</Text>
                  <Text style={styles.overflowListSubtitle}>
                    以下课程原节次已超出当日课时数（本地已保留），可移入空节次或删除暂存
                  </Text>
                </View>

                {overflowAssignmentsForDay.map((item) => (
                  <View key={item.id} style={styles.overflowItemRow}>
                    <View
                      style={[styles.overflowItemAccent, { backgroundColor: item.colorHex }]}
                    />
                    <View style={styles.overflowItemInfo}>
                      <Text style={styles.overflowItemSlot}>原第{item.slotIndex}节</Text>
                      <Text style={styles.overflowItemSubject}>{item.subject}</Text>
                      {item.taskDetail ? (
                        <Text style={styles.overflowItemTask} numberOfLines={2}>
                          {item.taskDetail}
                        </Text>
                      ) : null}
                      {item.sourceRef ? (
                        <Text style={styles.overflowItemRef} numberOfLines={1}>
                          出处：{item.sourceRef}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.overflowItemActions}>
                      {openSlotsForSelectedDay.length > 0 ? (
                        <Pressable
                          style={styles.reassignBtn}
                          onPress={() => setReassignTarget(item)}
                          disabled={isSaving}
                        >
                          <Text style={styles.reassignBtnText}>移入空节次</Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        style={styles.overflowDeleteBtn}
                        onPress={() => void handleDeleteOverflow(item)}
                        disabled={isSaving}
                      >
                        <Text style={styles.overflowDeleteBtnText}>删除暂存</Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}
          </ScrollView>
        </View>
      ) : (
        /* Full Mon-Sun compact overview grid */
        <ScrollView style={styles.body} contentContainerStyle={styles.weekGridOuter}>
          {allSlotNumbers.length === 0 ? (
            <View style={styles.emptySlotsCard}>
              <Text style={styles.emptySlotsText}>暂未配置课时槽，请先在作息编辑器中添加课时。</Text>
            </View>
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator>
              <View>
                <View style={styles.gridHeaderRow}>
                  <View style={styles.gridSlotHeaderCell}>
                    <Text style={styles.gridHeaderText}>节次</Text>
                  </View>
                  {DAYS.map((day) => (
                    <Pressable
                      key={day}
                      style={[
                        styles.gridDayHeaderCell,
                        selectedDay === day && styles.gridDayHeaderCellActive,
                      ]}
                      onPress={() => {
                        setSelectedDay(day);
                        setViewMode('day');
                      }}
                    >
                      <Text
                        style={[
                          styles.gridHeaderText,
                          selectedDay === day && styles.gridHeaderTextActive,
                        ]}
                      >
                        {WEEKDAY_NAMES[day]}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                {allSlotNumbers.map((slotNum) => (
                  <View key={slotNum} style={styles.gridRow}>
                    <View style={styles.gridSlotIndexCell}>
                      <Text style={styles.gridSlotIndexText}>第{slotNum}节</Text>
                    </View>
                    {DAYS.map((day) => {
                      const slotBlock = (classSlotsByDay[day] ?? []).find(
                        (b) => b.slotIndex === slotNum,
                      );
                      if (!slotBlock) {
                        return (
                          <View key={day} style={[styles.gridCell, styles.gridCellDisabled]}>
                            <Text style={styles.gridCellDisabledText}>—</Text>
                          </View>
                        );
                      }
                      const assignment = assignmentIndex.get(`${day}:${slotNum}`);
                      return (
                        <Pressable
                          key={day}
                          style={[
                            styles.gridCell,
                            assignment
                              ? {
                                  borderColor: assignment.colorHex,
                                  backgroundColor: '#FFFFFF',
                                }
                              : styles.gridCellEmpty,
                          ]}
                          onPress={() => openSlotEditor(day, slotBlock)}
                        >
                          {assignment ? (
                            <>
                              <View
                                style={[
                                  styles.gridCellTopDot,
                                  { backgroundColor: assignment.colorHex },
                                ]}
                              />
                              <Text style={styles.gridCellSubject} numberOfLines={2}>
                                {assignment.subject}
                              </Text>
                              {assignment.sourceRef ? (
                                <Text style={styles.gridCellRef} numberOfLines={1}>
                                  {assignment.sourceRef}
                                </Text>
                              ) : null}
                            </>
                          ) : (
                            <Text style={styles.gridCellPlus}>＋</Text>
                          )}
                        </Pressable>
                      );
                    })}
                  </View>
                ))}
              </View>
            </ScrollView>
          )}
        </ScrollView>
      )}

      {/* Course slot editor modal */}
      <Modal
        visible={editorTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setModalError(null);
          setEditorTarget(null);
        }}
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
              <Text style={styles.modalTitle}>
                {editorTarget
                  ? `${WEEKDAY_NAMES[editorTarget.dayOfWeek]} · ${editorTarget.blockTitle}`
                  : '编辑课程'}
              </Text>
              {editorTarget ? (
                <Text style={styles.modalSubtitle}>时段：{editorTarget.timeRange}</Text>
              ) : null}

              {editorTarget?.existing?.sourceRef ? (
                <View style={styles.modalSourceRefBox}>
                  <Text style={styles.modalSourceRefLabel}>
                    章节出处（离线只读）：{editorTarget.existing.sourceRef}
                  </Text>
                </View>
              ) : null}

              <Text style={styles.inputLabel}>科目名称 *</Text>
              <TextInput
                style={styles.textInput}
                value={subjectInput}
                onChangeText={(text) => {
                  setSubjectInput(text);
                  if (validationError) {
                    setValidationError(null);
                  }
                }}
                placeholder="例如：高等数学 / 英语阅读"
                placeholderTextColor="#94A3B8"
              />
              {validationError ? <Text style={styles.errorText}>{validationError}</Text> : null}

              <Text style={styles.inputLabel}>本节任务 / 章节目标</Text>
              <TextInput
                style={[styles.textInput, styles.multilineInput]}
                value={taskInput}
                onChangeText={setTaskInput}
                placeholder="例如：完成第2章导数习题 1~15"
                placeholderTextColor="#94A3B8"
                multiline
              />

              <Text style={styles.inputLabel}>课程颜色标签</Text>
              <View style={styles.swatchRow}>
                {COLOR_SWATCHES.map((hex) => {
                  const selected = selectedColor === hex;
                  return (
                    <Pressable
                      key={hex}
                      style={[
                        styles.swatchCircle,
                        { backgroundColor: hex },
                        selected && styles.swatchCircleSelected,
                      ]}
                      onPress={() => setSelectedColor(hex)}
                    >
                      {selected ? <Text style={styles.swatchCheck}>✓</Text> : null}
                    </Pressable>
                  );
                })}
              </View>

              {modalError ? (
                <View style={styles.modalErrorBanner}>
                  <Text style={styles.errorBannerText}>{modalError}</Text>
                  <Pressable style={styles.errorDismissBtn} onPress={() => setModalError(null)}>
                    <Text style={styles.errorDismissText}>关闭</Text>
                  </Pressable>
                </View>
              ) : null}

              <View style={styles.modalActions}>
                {editorTarget?.existing ? (
                  <Pressable
                    style={styles.deleteBtn}
                    onPress={() => void handleDeleteCourse()}
                    disabled={isSaving}
                  >
                    <Text style={styles.deleteBtnText}>清空此节</Text>
                  </Pressable>
                ) : (
                  <View />
                )}

                <View style={styles.modalRightBtns}>
                  <Pressable
                    style={styles.cancelBtn}
                    onPress={() => {
                      setModalError(null);
                      setEditorTarget(null);
                    }}
                    disabled={isSaving}
                  >
                    <Text style={styles.cancelBtnText}>取消</Text>
                  </Pressable>
                  <Pressable
                    style={styles.saveBtn}
                    onPress={() => void handleSaveCourse()}
                    disabled={isSaving}
                  >
                    <Text style={styles.saveBtnText}>{isSaving ? '保存中…' : '保存'}</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Overflow slot reassignment modal */}
      <Modal
        visible={reassignTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setReassignTarget(null)}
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
              <Text style={styles.modalTitle}>移入空节次</Text>
              {reassignTarget ? (
                <Text style={styles.modalSubtitle}>
                  将「{WEEKDAY_NAMES[reassignTarget.dayOfWeek]} · 原第{reassignTarget.slotIndex}节{' '}
                  {reassignTarget.subject}」移入以下空闲课时槽：
                </Text>
              ) : null}

              <View style={styles.reassignSlotsList}>
                {openSlotsForSelectedDay.map((slot) => {
                  const targetSlotIndex = slot.slotIndex ?? 0;
                  return (
                    <Pressable
                      key={slot.id}
                      style={styles.reassignSlotOption}
                      onPress={() => {
                        if (reassignTarget) {
                          void handleReassignOverflow(reassignTarget, targetSlotIndex);
                        }
                      }}
                      disabled={isSaving}
                    >
                      <Text style={styles.reassignSlotOptionTitle}>{slot.title}</Text>
                      <Text style={styles.reassignSlotOptionTime}>
                        {formatMinuteOfDay(slot.startMin)} - {formatMinuteOfDay(slot.endMin)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={styles.modalActions}>
                <View />
                <Pressable
                  style={styles.cancelBtn}
                  onPress={() => setReassignTarget(null)}
                  disabled={isSaving}
                >
                  <Text style={styles.cancelBtnText}>取消</Text>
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
  header: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  pageTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
  },
  pageSubtitle: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 2,
  },
  modeSwitch: {
    flexDirection: 'row',
    backgroundColor: '#E2E8F0',
    borderRadius: 10,
    padding: 3,
  },
  modeBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  modeBtnActive: {
    backgroundColor: '#FFFFFF',
  },
  modeBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#475569',
  },
  modeBtnTextActive: {
    color: '#0F766E',
    fontWeight: '700',
  },
  overflowBanner: {
    marginHorizontal: 16,
    marginBottom: 8,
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
  body: {
    flex: 1,
  },
  dayTabsScroll: {
    maxHeight: 80,
  },
  dayTabsRow: {
    paddingHorizontal: 16,
    gap: 8,
    alignItems: 'center',
  },
  dayTab: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignItems: 'center',
    minWidth: 58,
  },
  dayTabActive: {
    backgroundColor: '#14332B',
    borderColor: '#14332B',
  },
  dayTabLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E293B',
  },
  dayTabLabelActive: {
    color: '#F8FAFC',
  },
  dayTabCount: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 1,
  },
  dayTabCountActive: {
    color: '#A7F3D0',
  },
  dayOverflowBadge: {
    marginTop: 2,
    backgroundColor: '#FEF3C7',
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  dayOverflowBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#92400E',
  },
  templateInfoBar: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  templateInfoText: {
    fontSize: 12,
    color: '#475569',
    fontWeight: '500',
  },
  daySlotsList: {
    paddingHorizontal: 16,
    paddingBottom: 28,
    gap: 10,
  },
  emptySlotsCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  emptySlotsText: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
  },
  slotCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    flexDirection: 'row',
    overflow: 'hidden',
  },
  slotAccentBar: {
    width: 6,
  },
  slotMain: {
    flex: 1,
    padding: 13,
    gap: 4,
  },
  slotHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  slotBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F766E',
  },
  slotTimeText: {
    fontSize: 12,
    color: '#64748B',
    fontVariant: ['tabular-nums'],
  },
  slotSubject: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  slotTask: {
    fontSize: 13,
    color: '#475569',
  },
  slotEmptyHint: {
    fontSize: 13,
    color: '#94A3B8',
    fontStyle: 'italic',
  },
  sourceRefChip: {
    alignSelf: 'flex-start',
    backgroundColor: '#EEF2FF',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    marginTop: 2,
  },
  sourceRefChipText: {
    fontSize: 11,
    color: '#3730A3',
    fontWeight: '600',
  },
  weekGridOuter: {
    padding: 16,
    paddingBottom: 28,
  },
  gridHeaderRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 6,
  },
  gridSlotHeaderCell: {
    width: 54,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#E2E8F0',
    borderRadius: 8,
  },
  gridDayHeaderCell: {
    width: 82,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
  },
  gridDayHeaderCellActive: {
    backgroundColor: '#14332B',
    borderColor: '#14332B',
  },
  gridHeaderText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1E293B',
  },
  gridHeaderTextActive: {
    color: '#F8FAFC',
  },
  gridRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 6,
  },
  gridSlotIndexCell: {
    width: 54,
    minHeight: 62,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
  },
  gridSlotIndexText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#475569',
  },
  gridCell: {
    width: 82,
    minHeight: 62,
    borderRadius: 8,
    borderWidth: 1.5,
    padding: 6,
    justifyContent: 'center',
  },
  gridCellEmpty: {
    borderStyle: 'dashed',
    borderColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
    alignItems: 'center',
  },
  gridCellDisabled: {
    borderColor: '#E2E8F0',
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
  },
  gridCellDisabledText: {
    color: '#94A3B8',
    fontSize: 12,
  },
  gridCellTopDot: {
    width: 18,
    height: 4,
    borderRadius: 2,
    marginBottom: 4,
  },
  gridCellSubject: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
  },
  gridCellRef: {
    fontSize: 10,
    color: '#4338CA',
    marginTop: 2,
  },
  gridCellPlus: {
    fontSize: 16,
    color: '#94A3B8',
    fontWeight: '600',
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
    marginHorizontal: 16,
    marginBottom: 8,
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
  modalErrorBanner: {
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
  overflowListCard: {
    marginTop: 6,
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#F59E0B',
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  overflowListHeader: {
    gap: 3,
  },
  overflowListTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#92400E',
  },
  overflowListSubtitle: {
    fontSize: 12,
    color: '#B45309',
    lineHeight: 17,
  },
  overflowItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#FDE68A',
    overflow: 'hidden',
    paddingRight: 10,
    gap: 10,
  },
  overflowItemAccent: {
    width: 5,
    alignSelf: 'stretch',
  },
  overflowItemInfo: {
    flex: 1,
    paddingVertical: 10,
    gap: 2,
  },
  overflowItemSlot: {
    fontSize: 11,
    fontWeight: '700',
    color: '#B45309',
  },
  overflowItemSubject: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  overflowItemTask: {
    fontSize: 12,
    color: '#475569',
  },
  overflowItemRef: {
    fontSize: 11,
    color: '#4338CA',
  },
  overflowItemActions: {
    gap: 6,
    paddingVertical: 8,
  },
  reassignBtn: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#0F766E',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    alignItems: 'center',
  },
  reassignBtnText: {
    color: '#0F766E',
    fontSize: 11,
    fontWeight: '700',
  },
  overflowDeleteBtn: {
    backgroundColor: '#FEE2E2',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    alignItems: 'center',
  },
  overflowDeleteBtnText: {
    color: '#991B1B',
    fontSize: 11,
    fontWeight: '700',
  },
  reassignSlotsList: {
    gap: 8,
    marginTop: 4,
  },
  reassignSlotOption: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  reassignSlotOptionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F766E',
  },
  reassignSlotOptionTime: {
    fontSize: 12,
    color: '#475569',
    fontVariant: ['tabular-nums'],
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 18,
    gap: 8,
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
  modalSourceRefBox: {
    backgroundColor: '#EEF2FF',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginTop: 2,
  },
  modalSourceRefLabel: {
    fontSize: 12,
    color: '#3730A3',
    fontWeight: '600',
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
    marginTop: 4,
  },
  textInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
    color: '#0F172A',
    backgroundColor: '#FFFFFF',
  },
  multilineInput: {
    minHeight: 68,
    textAlignVertical: 'top',
  },
  errorText: {
    fontSize: 12,
    color: '#DC2626',
    fontWeight: '600',
  },
  swatchRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 2,
  },
  swatchCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchCircleSelected: {
    borderWidth: 2.5,
    borderColor: '#0F172A',
  },
  swatchCheck: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
  },
  modalRightBtns: {
    flexDirection: 'row',
    gap: 8,
  },
  deleteBtn: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#FEE2E2',
  },
  deleteBtnText: {
    color: '#B91C1C',
    fontSize: 13,
    fontWeight: '700',
  },
  cancelBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
  },
  cancelBtnText: {
    color: '#475569',
    fontSize: 14,
    fontWeight: '600',
  },
  saveBtn: {
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#0F766E',
  },
  saveBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
});

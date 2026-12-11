import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ScheduleDiffModal } from '../components/ScheduleDiffModal';
import { ScheduleSnapshotPayload } from '../data/scheduleRepository';
import {
  ChatEditStreamEvent,
  fetchSyllabus,
  fetchWeeklyReflection,
  PlannerStreamEvent,
  SchedulePlanProposal,
  streamChatEdit,
  streamGenerateSchedule,
  SyllabusDocument,
  SyllabusItem,
  SyllabusItemStatus,
  updateSyllabusItemStatus,
  uploadSyllabusText,
  WeeklyReflectionResponse,
} from '../services/aiClient';
import { useAppStore } from '../store/useAppStore';

type SubViewKey = 'chat' | 'syllabus' | 'reflection';
type ChatMode = 'generate' | 'chat_edit';

interface ChatMessageEntry {
  id: string;
  role: 'user' | 'assistant';
  mode: ChatMode;
  text: string;
  proposal: SchedulePlanProposal | null;
  applied?: boolean;
}

const SYLLABUS_STATUS_BADGE: Readonly<
  Record<SyllabusItemStatus, { label: string; bg: string; fg: string }>
> = {
  pending: { label: '待安排', bg: '#FEF3C7', fg: '#92400E' },
  scheduled: { label: '已排入', bg: '#DBEAFE', fg: '#1D4ED8' },
  completed: { label: '已完成', bg: '#DCFCE7', fg: '#166534' },
};

const QUICK_PROMPTS: Readonly<Record<ChatMode, readonly string[]>> = {
  generate: [
    '把已选大纲任务均匀排入本周上午和下午空余课时',
    '优先在周二、周四上午安排重点科目，保留全部午休和三餐',
  ],
  chat_edit: [
    '把周三第1节调到周五第2节，仅调整这两天',
    '把周三单节时长改为45分钟、课间10分钟（仅周三）',
  ],
};

function formatPercent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function describePlannerEvent(ev: PlannerStreamEvent): string {
  if (ev.event === 'stage') {
    const stageMap: Record<string, string> = {
      plan: '生成方案',
      verify: '规则校验',
      repair: '冲突自修复',
      completed: '校验通过',
    };
    const label = ev.stage ? (stageMap[ev.stage] ?? ev.stage) : '处理中';
    return `[${label}] ${ev.message ?? ''}`.trim();
  }
  if (ev.event === 'violation') {
    return `[发现 ${ev.violations.length} 项约束冲突] ${ev.message ?? ''}`.trim();
  }
  if (ev.event === 'proposal') {
    return `[完成] ${ev.message ?? '已生成可预览提案'}`;
  }
  return `[异常] ${ev.message ?? '未知错误'}`;
}

function describeChatEditEvent(ev: ChatEditStreamEvent): string | null {
  if (ev.event === 'tool_call') {
    return `调用工具：${ev.toolName ?? 'unknown'}`;
  }
  if (ev.event === 'tool_result') {
    const status =
      ev.toolResult && typeof ev.toolResult.status === 'string'
        ? ev.toolResult.status
        : 'done';
    return `工具返回（${ev.toolName ?? 'tool'}）：${status}`;
  }
  if (ev.event === 'proposal') {
    return '已生成调课提案，可点击预览 Diff';
  }
  if (ev.event === 'error') {
    return `执行受阻：${ev.content ?? '校验未通过'}`;
  }
  return null;
}

/**
 * Phase 2/3 AI Assistant screen:
 * 1) Streaming SSE natural-language planner & chat editor with Diff preview + Undo
 * 2) RAG syllabus upload & 50-minute backlog task pool
 * 3) Weekly self-discipline reflection & adjustment proposal preview
 */
export function AiAssistantScreen(): React.JSX.Element {
  const templates = useAppStore((s) => s.templates);
  const blocksByTemplateId = useAppStore((s) => s.blocksByTemplateId);
  const weekdayMap = useAppStore((s) => s.weekdayMap);
  const assignments = useAppStore((s) => s.assignments);
  const snapshots = useAppStore((s) => s.snapshots);
  const recentLogs = useAppStore((s) => s.recentLogs);
  const backendUrl = useAppStore((s) => s.backendUrl);
  const aiOnline = useAppStore((s) => s.aiOnline);
  const aiModel = useAppStore((s) => s.aiModel);
  const probeAiHealth = useAppStore((s) => s.probeAiHealth);
  const applyAiProposal = useAppStore((s) => s.applyAiProposal);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);

  const [subView, setSubView] = useState<SubViewKey>('chat');
  const [isProbing, setIsProbing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [warningBanner, setWarningBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  // Chat / Planner SSE state
  const [chatMode, setChatMode] = useState<ChatMode>('generate');
  const [promptInput, setPromptInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamStatusLines, setStreamStatusLines] = useState<string[]>([]);
  const [messages, setMessages] = useState<ChatMessageEntry[]>([]);
  const [isUndoing, setIsUndoing] = useState(false);
  const sessionIdRef = useRef<string>(`mobile_${Date.now()}`);
  const msgSeqRef = useRef<number>(0);

  // Syllabus RAG state
  const [documents, setDocuments] = useState<SyllabusDocument[]>([]);
  const [syllabusItems, setSyllabusItems] = useState<SyllabusItem[]>([]);
  const [selectedSyllabusIds, setSelectedSyllabusIds] = useState<string[]>([]);
  const [filenameInput, setFilenameInput] = useState('study_outline.md');
  const [subjectInput, setSubjectInput] = useState('');
  const [outlineContent, setOutlineContent] = useState('');
  const [isLoadingSyllabus, setIsLoadingSyllabus] = useState(false);
  const [isUploadingSyllabus, setIsUploadingSyllabus] = useState(false);
  const [updatingItemId, setUpdatingItemId] = useState<string | null>(null);
  const hasLoadedSyllabusRef = useRef(false);
  const syllabusLoadSeqRef = useRef(0);
  const syllabusInFlightRef = useRef<{
    seq: number;
    url: string;
    promise: Promise<SyllabusItem[] | null>;
  } | null>(null);
  const latestBackendUrlRef = useRef(backendUrl);
  latestBackendUrlRef.current = backendUrl;

  // Weekly Reflection state
  const [reflection, setReflection] = useState<WeeklyReflectionResponse | null>(null);
  const [isLoadingReflection, setIsLoadingReflection] = useState(false);

  // Diff Preview Modal state
  const [previewTarget, setPreviewTarget] = useState<{
    proposal: SchedulePlanProposal;
    sourceMessageId?: string;
  } | null>(null);
  const [isApplyingProposal, setIsApplyingProposal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentScheduleState = useMemo<ScheduleSnapshotPayload>(
    () => ({
      templates,
      blocksByTemplateId,
      weekdayMap,
      assignments,
    }),
    [templates, blocksByTemplateId, weekdayMap, assignments],
  );

  const selectedSyllabusItems = useMemo(() => {
    const idSet = new Set(selectedSyllabusIds);
    return syllabusItems.filter((item) => idSet.has(item.id));
  }, [syllabusItems, selectedSyllabusIds]);

  const handleRefreshHealth = async () => {
    if (isProbing) {
      return;
    }
    setIsProbing(true);
    setErrorBanner(null);
    setWarningBanner(null);
    try {
      const ok = await probeAiHealth();
      if (mountedRef.current && ok) {
        setNoticeBanner('已连接到本地 AI 引擎');
      }
    } finally {
      if (mountedRef.current) {
        setIsProbing(false);
      }
    }
  };

  const loadSyllabusPool = async (): Promise<SyllabusItem[] | null> => {
    if (!aiOnline) {
      return null;
    }
    const targetUrl = backendUrl;
    if (syllabusInFlightRef.current && syllabusInFlightRef.current.url === targetUrl) {
      return syllabusInFlightRef.current.promise;
    }

    const seq = (syllabusLoadSeqRef.current += 1);
    setErrorBanner(null);
    setIsLoadingSyllabus(true);

    const task = (async (): Promise<SyllabusItem[] | null> => {
      try {
        const data = await fetchSyllabus(targetUrl);
        if (
          !mountedRef.current ||
          seq !== syllabusLoadSeqRef.current ||
          latestBackendUrlRef.current !== targetUrl
        ) {
          return null;
        }
        setDocuments(data.documents);
        setSyllabusItems(data.items);
        hasLoadedSyllabusRef.current = true;
        return data.items;
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          seq === syllabusLoadSeqRef.current &&
          latestBackendUrlRef.current === targetUrl
        ) {
          setErrorBanner(err instanceof Error ? err.message : '读取大纲任务池失败');
        }
        return null;
      } finally {
        if (syllabusInFlightRef.current?.seq === seq) {
          syllabusInFlightRef.current = null;
        }
        if (mountedRef.current && seq === syllabusLoadSeqRef.current) {
          setIsLoadingSyllabus(false);
        }
      }
    })();

    syllabusInFlightRef.current = { seq, url: targetUrl, promise: task };
    return task;
  };

  useEffect(() => {
    syllabusLoadSeqRef.current += 1;
    syllabusInFlightRef.current = null;
    hasLoadedSyllabusRef.current = false;
    setDocuments([]);
    setSyllabusItems([]);
    setSelectedSyllabusIds([]);
    setReflection(null);
    setIsLoadingSyllabus(false);
  }, [backendUrl]);

  useEffect(() => {
    if (aiOnline && !hasLoadedSyllabusRef.current) {
      void loadSyllabusPool();
    }
  }, [aiOnline, backendUrl]);

  const handleSendPrompt = async () => {
    const trimmed = promptInput.trim();
    if (!trimmed || !aiOnline || isStreaming) {
      return;
    }

    const targetUrl = backendUrl;
    setErrorBanner(null);
    setWarningBanner(null);
    setNoticeBanner(null);
    setIsStreaming(true);
    setStreamStatusLines([]);

    msgSeqRef.current += 1;
    const userMsg: ChatMessageEntry = {
      id: `msg_u_${msgSeqRef.current}`,
      role: 'user',
      mode: chatMode,
      text: trimmed,
      proposal: null,
    };
    setMessages((prev) => [...prev, userMsg]);
    setPromptInput('');

    try {
      if (chatMode === 'generate') {
        let activeSyllabusItems = syllabusItems;
        if (!hasLoadedSyllabusRef.current) {
          const loaded = await loadSyllabusPool();
          if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
            return;
          }
          if (loaded !== null) {
            activeSyllabusItems = loaded;
          }
        }

        const selectedIdSet = new Set(selectedSyllabusIds);
        const currentSelected = activeSyllabusItems.filter((item) =>
          selectedIdSet.has(item.id),
        );
        const itemsToUse =
          currentSelected.length > 0
            ? currentSelected
            : activeSyllabusItems.filter((item) => item.status === 'pending');

        const proposal = await streamGenerateSchedule(
          targetUrl,
          {
            state: currentScheduleState,
            goal: trimmed,
            syllabusItems: itemsToUse,
          },
          (ev) => {
            if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
              return;
            }
            const line = describePlannerEvent(ev);
            setStreamStatusLines((prev) => [...prev.slice(-5), line]);
          },
        );

        if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
          return;
        }
        msgSeqRef.current += 1;
        setMessages((prev) => [
          ...prev,
          {
            id: `msg_a_${msgSeqRef.current}`,
            role: 'assistant',
            mode: 'generate',
            text: proposal
              ? `${proposal.summary}\n${proposal.reasoning}`.trim()
              : '未收到有效排课方案，请补充目标后重试。',
            proposal,
          },
        ]);
      } else {
        const result = await streamChatEdit(
          targetUrl,
          {
            sessionId: sessionIdRef.current,
            message: trimmed,
            state: currentScheduleState,
          },
          (ev) => {
            if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
              return;
            }
            const line = describeChatEditEvent(ev);
            if (line) {
              setStreamStatusLines((prev) => [...prev.slice(-5), line]);
            }
          },
        );

        if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
          return;
        }
        msgSeqRef.current += 1;
        setMessages((prev) => [
          ...prev,
          {
            id: `msg_a_${msgSeqRef.current}`,
            role: 'assistant',
            mode: 'chat_edit',
            text: result.reply || '已完成调课解析。',
            proposal: result.proposal,
          },
        ]);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        const msg = err instanceof Error ? err.message : 'AI 请求失败，请检查后端状态';
        setErrorBanner(msg);
      }
    } finally {
      if (mountedRef.current) {
        setIsStreaming(false);
      }
    }
  };

  const handleResetChatSession = () => {
    sessionIdRef.current = `mobile_${Date.now()}`;
    setMessages([]);
    setStreamStatusLines([]);
    setNoticeBanner('已开启新的 AI 对话上下文');
  };

  const handleUploadSyllabus = async () => {
    const content = outlineContent.trim();
    if (!content || !aiOnline || isUploadingSyllabus) {
      return;
    }

    const targetUrl = backendUrl;
    setErrorBanner(null);
    setWarningBanner(null);
    setNoticeBanner(null);
    setIsUploadingSyllabus(true);
    try {
      const rawFilename = filenameInput.trim() || 'study_outline.md';
      const lowerFilename = rawFilename.toLowerCase();
      const normalizedFilename =
        lowerFilename.endsWith('.md') ||
        lowerFilename.endsWith('.markdown') ||
        lowerFilename.endsWith('.txt')
          ? rawFilename
          : `${rawFilename}.md`;

      const uploaded = await uploadSyllabusText(targetUrl, {
        filename: normalizedFilename,
        content,
        subject: subjectInput.trim() || undefined,
        lessonMinutes: 50,
      });

      if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
        return;
      }

      setDocuments((prev) => [
        uploaded.document,
        ...prev.filter((doc) => doc.id !== uploaded.document.id),
      ]);
      setSyllabusItems((prev) => [
        ...uploaded.items,
        ...prev.filter(
          (existing) => !uploaded.items.some((next) => next.id === existing.id),
        ),
      ]);
      const newPendingIds = uploaded.items
        .filter((item) => item.status === 'pending')
        .map((item) => item.id);
      setSelectedSyllabusIds((prev) => Array.from(new Set([...prev, ...newPendingIds])));
      setOutlineContent('');
      setNoticeBanner(
        `已拆解「${uploaded.document.filename}」为 ${uploaded.items.length} 个 50 分钟学习任务`,
      );
    } catch (err: unknown) {
      if (mountedRef.current && latestBackendUrlRef.current === targetUrl) {
        setErrorBanner(err instanceof Error ? err.message : '上传并拆解大纲失败');
      }
    } finally {
      if (mountedRef.current) {
        setIsUploadingSyllabus(false);
      }
    }
  };

  const handleToggleItemStatus = async (item: SyllabusItem) => {
    if (!aiOnline || updatingItemId) {
      return;
    }
    const targetUrl = backendUrl;
    const nextStatus: SyllabusItemStatus =
      item.status === 'completed' ? 'pending' : 'completed';
    setErrorBanner(null);
    setUpdatingItemId(item.id);
    try {
      const updated = await updateSyllabusItemStatus(targetUrl, item.id, nextStatus);
      if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
        return;
      }
      setSyllabusItems((prev) =>
        prev.map((row) => (row.id === updated.id ? updated : row)),
      );
    } catch (err: unknown) {
      if (mountedRef.current && latestBackendUrlRef.current === targetUrl) {
        setErrorBanner(err instanceof Error ? err.message : '更新任务状态失败');
      }
    } finally {
      if (mountedRef.current) {
        setUpdatingItemId(null);
      }
    }
  };

  const toggleSelectSyllabusItem = (itemId: string) => {
    setSelectedSyllabusIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
    );
  };

  const handleGenerateReflection = async () => {
    if (!aiOnline || isLoadingReflection) {
      return;
    }
    const targetUrl = backendUrl;
    setErrorBanner(null);
    setWarningBanner(null);
    setNoticeBanner(null);
    setIsLoadingReflection(true);
    try {
      if (!hasLoadedSyllabusRef.current) {
        await loadSyllabusPool();
        if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
          return;
        }
      }
      const res = await fetchWeeklyReflection(targetUrl, {
        logs: recentLogs,
        state: currentScheduleState,
      });
      if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
        return;
      }
      setReflection(res);
    } catch (err: unknown) {
      if (mountedRef.current && latestBackendUrlRef.current === targetUrl) {
        setErrorBanner(err instanceof Error ? err.message : '生成本周自律复盘失败');
      }
    } finally {
      if (mountedRef.current) {
        setIsLoadingReflection(false);
      }
    }
  };

  const handleConfirmProposal = async (proposal: SchedulePlanProposal) => {
    if (isApplyingProposal) {
      return;
    }
    const targetUrl = backendUrl;
    const wasAiOnline = aiOnline;
    const currentSyllabusSnapshot = syllabusItems;
    setModalError(null);
    setErrorBanner(null);
    setWarningBanner(null);
    setIsApplyingProposal(true);
    try {
      const applyResult = await applyAiProposal(proposal);
      if (!mountedRef.current) {
        return;
      }
      if (previewTarget?.sourceMessageId) {
        const appliedMsgId = previewTarget.sourceMessageId;
        setMessages((prev) =>
          prev.map((msg) => (msg.id === appliedMsgId ? { ...msg, applied: true } : msg)),
        );
      }
      setPreviewTarget(null);
      if (applyResult.bellSyncWarning) {
        setNoticeBanner(null);
        setWarningBanner(applyResult.bellSyncWarning);
      } else {
        setNoticeBanner('已保存「AI 修改前自动备份」，新课表与 48 小时打铃队列已更新。');
      }
      setIsApplyingProposal(false);

      const referencedIds = Array.from(new Set(proposal.referencedSyllabusItemIds));
      if (
        wasAiOnline &&
        latestBackendUrlRef.current === targetUrl &&
        referencedIds.length > 0
      ) {
        const pendingIds = referencedIds.filter((id) =>
          currentSyllabusSnapshot.some(
            (item) => item.id === id && item.status === 'pending',
          ),
        );
        if (pendingIds.length > 0) {
          const results = await Promise.allSettled(
            pendingIds.map((id) =>
              updateSyllabusItemStatus(targetUrl, id, 'scheduled'),
            ),
          );
          if (!mountedRef.current || latestBackendUrlRef.current !== targetUrl) {
            return;
          }
          const updatedById = new Map<string, SyllabusItem>();
          for (const res of results) {
            if (res.status === 'fulfilled') {
              updatedById.set(res.value.id, res.value);
            }
          }
          if (updatedById.size > 0) {
            setSyllabusItems((prev) =>
              prev.map((item) => updatedById.get(item.id) ?? item),
            );
            setSelectedSyllabusIds((prev) =>
              prev.filter((id) => !updatedById.has(id)),
            );
          }
        }
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setModalError(err instanceof Error ? err.message : '应用提案失败，本地课表未被修改');
      }
    } finally {
      if (mountedRef.current) {
        setIsApplyingProposal(false);
      }
    }
  };

  const handleUndoLatest = async () => {
    if (isUndoing || snapshots.length === 0) {
      return;
    }
    setErrorBanner(null);
    setWarningBanner(null);
    setNoticeBanner(null);
    setIsUndoing(true);
    try {
      const restored = await undoLastSnapshot();
      if (mountedRef.current) {
        setNoticeBanner(
          restored ? '已撤回至上一份备份快照并重建打铃队列' : '暂无可撤销的快照记录',
        );
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setErrorBanner(err instanceof Error ? err.message : '撤销快照失败');
      }
    } finally {
      if (mountedRef.current) {
        setIsUndoing(false);
      }
    }
  };

  const latestSnapshot = snapshots[0] ?? null;

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.flexOne}
      >
        {/* Header with live health probe badge */}
        <View style={styles.header}>
          <View style={styles.headerTopRow}>
            <View style={styles.headerTitleWrap}>
              <Text style={styles.pageTitle}>AI 助手</Text>
              <Text style={styles.pageSubtitle} numberOfLines={1}>
                服务地址：{backendUrl}
              </Text>
            </View>
            <Pressable
              style={[styles.refreshBtn, isProbing && styles.btnDisabled]}
              onPress={() => void handleRefreshHealth()}
              disabled={isProbing}
            >
              <Text style={styles.refreshBtnText}>{isProbing ? '检测中…' : '刷新连接'}</Text>
            </Pressable>
          </View>

          <View style={styles.statusRow}>
            <View
              style={[
                styles.healthBadge,
                aiOnline ? styles.healthBadgeOnline : styles.healthBadgeOffline,
              ]}
            >
              <View
                style={[
                  styles.healthDot,
                  { backgroundColor: aiOnline ? '#16A34A' : '#94A3B8' },
                ]}
              />
              <Text
                style={[
                  styles.healthBadgeText,
                  aiOnline ? styles.healthTextOnline : styles.healthTextOffline,
                ]}
              >
                {aiOnline
                  ? `AI 引擎在线 · ${aiModel ?? '已就绪'}`
                  : 'AI 引擎未连接'}
              </Text>
            </View>

            {latestSnapshot ? (
              <Pressable
                style={[styles.undoPillBtn, isUndoing && styles.btnDisabled]}
                onPress={() => void handleUndoLatest()}
                disabled={isUndoing}
              >
                <Text style={styles.undoPillText}>
                  {isUndoing ? '撤销中…' : '↩ 撤销上次 AI 修改'}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {!aiOnline ? (
            <View style={styles.offlineBanner}>
              <Text style={styles.offlineBannerText}>
                AI 引擎未连接，离线课表与打铃正常使用（可在「设置」修改后端地址后点击刷新连接）
              </Text>
            </View>
          ) : null}

          {errorBanner ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{errorBanner}</Text>
              <Pressable style={styles.bannerDismissBtn} onPress={() => setErrorBanner(null)}>
                <Text style={styles.bannerDismissText}>关闭</Text>
              </Pressable>
            </View>
          ) : null}

          {warningBanner ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningBannerText}>{warningBanner}</Text>
              <Pressable style={styles.warningDismissBtn} onPress={() => setWarningBanner(null)}>
                <Text style={styles.warningDismissText}>知道了</Text>
              </Pressable>
            </View>
          ) : null}

          {noticeBanner ? (
            <View style={styles.noticeBanner}>
              <Text style={styles.noticeBannerText}>{noticeBanner}</Text>
              <Pressable style={styles.noticeDismissBtn} onPress={() => setNoticeBanner(null)}>
                <Text style={styles.noticeDismissText}>知道了</Text>
              </Pressable>
            </View>
          ) : null}

          {/* 3-view segmented bar */}
          <View style={styles.segmentTrack}>
            {(
              [
                { key: 'chat', label: '排课/调课对话' },
                { key: 'syllabus', label: '大纲任务池' },
                { key: 'reflection', label: '本周复盘' },
              ] as const
            ).map((tab) => {
              const active = subView === tab.key;
              return (
                <Pressable
                  key={tab.key}
                  style={[styles.segmentBtn, active && styles.segmentBtnActive]}
                  onPress={() => setSubView(tab.key)}
                >
                  <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Sub-view content */}
        <ScrollView
          style={styles.flexOne}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {subView === 'chat' ? (
            <>
              <View style={styles.card}>
                <View style={styles.modeHeaderRow}>
                  <View style={styles.modeSwitch}>
                    <Pressable
                      style={[
                        styles.modeBtn,
                        chatMode === 'generate' && styles.modeBtnActive,
                      ]}
                      onPress={() => setChatMode('generate')}
                    >
                      <Text
                        style={[
                          styles.modeBtnText,
                          chatMode === 'generate' && styles.modeBtnTextActive,
                        ]}
                      >
                        智能排课
                      </Text>
                    </Pressable>
                    <Pressable
                      style={[
                        styles.modeBtn,
                        chatMode === 'chat_edit' && styles.modeBtnActive,
                      ]}
                      onPress={() => setChatMode('chat_edit')}
                    >
                      <Text
                        style={[
                          styles.modeBtnText,
                          chatMode === 'chat_edit' && styles.modeBtnTextActive,
                        ]}
                      >
                        对话调课
                      </Text>
                    </Pressable>
                  </View>

                  {messages.length > 0 ? (
                    <Pressable style={styles.clearChatBtn} onPress={handleResetChatSession}>
                      <Text style={styles.clearChatText}>新对话</Text>
                    </Pressable>
                  ) : null}
                </View>

                <Text style={styles.helperText}>
                  {chatMode === 'generate'
                    ? `Plan → Verify → Repair 强约束排课（当前已选 ${selectedSyllabusItems.length} 项大纲任务，留空将自动读取待安排项）`
                    : '沙盒 Tool Calling 自然语言微调（如指定周几将自动独立模板隔离，不误改其他天）'}
                </Text>

                {/* Quick prompts */}
                <View style={styles.chipWrap}>
                  {QUICK_PROMPTS[chatMode].map((preset) => (
                    <Pressable
                      key={preset}
                      style={styles.presetChip}
                      onPress={() => setPromptInput(preset)}
                    >
                      <Text style={styles.presetChipText}>{preset}</Text>
                    </Pressable>
                  ))}
                </View>

                <TextInput
                  style={styles.promptInput}
                  value={promptInput}
                  onChangeText={setPromptInput}
                  placeholder={
                    chatMode === 'generate'
                      ? '输入排课目标，例如：帮我把高数和英语均匀排入本周上午…'
                      : '输入调课指令，例如：把周三下午第1节换成英语阅读（仅周三）'
                  }
                  placeholderTextColor="#94A3B8"
                  multiline
                />

                <Pressable
                  style={[
                    styles.primaryBtn,
                    (!aiOnline || isStreaming || !promptInput.trim()) && styles.btnDisabled,
                  ]}
                  onPress={() => void handleSendPrompt()}
                  disabled={!aiOnline || isStreaming || !promptInput.trim()}
                >
                  <Text style={styles.primaryBtnText}>
                    {isStreaming
                      ? 'SSE 流式推演中…'
                      : chatMode === 'generate'
                        ? '生成强约束排课提案'
                        : '发送调课指令'}
                  </Text>
                </Pressable>

                {streamStatusLines.length > 0 ? (
                  <View style={styles.streamCard}>
                    <Text style={styles.streamTitle}>
                      {isStreaming ? '实时进度（SSE）' : '最近一次执行轨迹'}
                    </Text>
                    {streamStatusLines.map((line, idx) => (
                      <Text key={`${idx}_${line}`} style={styles.streamLine}>
                        • {line}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>

              {/* Conversation list */}
              {messages.length === 0 ? (
                <View style={styles.emptyCard}>
                  <Text style={styles.emptyTitle}>尚未发起排课或调课对话</Text>
                  <Text style={styles.emptyBody}>
                    AI 生成的所有变更均会先进入「预览变更 Diff」弹窗，经过本地冲突校验与「AI
                    修改前自动备份」后才会写入本地课表并重建打铃。
                  </Text>
                </View>
              ) : (
                messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  return (
                    <View
                      key={msg.id}
                      style={[
                        styles.msgCard,
                        isUser ? styles.msgCardUser : styles.msgCardAssistant,
                      ]}
                    >
                      <Text style={styles.msgRole}>
                        {isUser
                          ? `我 · ${msg.mode === 'generate' ? '智能排课' : '对话调课'}`
                          : 'ClassBegin AI'}
                      </Text>
                      <Text style={styles.msgText}>{msg.text}</Text>
                      {msg.proposal ? (
                        <View style={styles.proposalInlineBox}>
                          <Text style={styles.proposalInlineMeta}>
                            含 {msg.proposal.diffOps.length} 项变更
                            {msg.proposal.repairAttempts > 0
                              ? ` · 已自动修复 ${msg.proposal.repairAttempts} 次`
                              : ''}
                          </Text>
                          <Pressable
                            style={styles.previewDiffBtn}
                            onPress={() => {
                              setModalError(null);
                              setPreviewTarget({
                                proposal: msg.proposal!,
                                sourceMessageId: msg.id,
                              });
                            }}
                          >
                            <Text style={styles.previewDiffBtnText}>
                              {msg.applied ? '再次预览变更 Diff' : '预览变更 Diff'}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  );
                })
              )}

              {latestSnapshot ? (
                <View style={styles.snapshotCard}>
                  <View style={styles.snapshotInfo}>
                    <Text style={styles.snapshotTitle}>最近本地快照备份</Text>
                    <Text style={styles.snapshotMeta}>
                      原因：{latestSnapshot.reason}（共 {snapshots.length} 份历史快照）
                    </Text>
                  </View>
                  <Pressable
                    style={[styles.snapshotUndoBtn, isUndoing && styles.btnDisabled]}
                    onPress={() => void handleUndoLatest()}
                    disabled={isUndoing}
                  >
                    <Text style={styles.snapshotUndoText}>
                      {isUndoing ? '恢复中…' : '一键撤销'}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}

          {subView === 'syllabus' ? (
            <>
              <View style={styles.card}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={styles.cardTitle}>上传学习大纲（Markdown / TXT）</Text>
                  <Pressable
                    style={[
                      styles.secondarySmallBtn,
                      (!aiOnline || isLoadingSyllabus) && styles.btnDisabled,
                    ]}
                    onPress={() => void loadSyllabusPool()}
                    disabled={!aiOnline || isLoadingSyllabus}
                  >
                    <Text style={styles.secondarySmallBtnText}>
                      {isLoadingSyllabus ? '加载中…' : '刷新任务池'}
                    </Text>
                  </Pressable>
                </View>

                <View style={styles.rowInputs}>
                  <View style={styles.flexOne}>
                    <Text style={styles.inputLabel}>文件名</Text>
                    <TextInput
                      style={styles.inputField}
                      value={filenameInput}
                      onChangeText={setFilenameInput}
                      placeholder="study_outline.md"
                      placeholderTextColor="#94A3B8"
                      autoCapitalize="none"
                    />
                  </View>
                  <View style={styles.flexOne}>
                    <Text style={styles.inputLabel}>科目（可选）</Text>
                    <TextInput
                      style={styles.inputField}
                      value={subjectInput}
                      onChangeText={setSubjectInput}
                      placeholder="例如：高等数学"
                      placeholderTextColor="#94A3B8"
                    />
                  </View>
                </View>

                <Text style={styles.inputLabel}>大纲正文（按目录结构拆解为 50 分钟学习单元）</Text>
                <TextInput
                  style={styles.outlineInput}
                  value={outlineContent}
                  onChangeText={setOutlineContent}
                  placeholder="# 第1章 函数与极限&#10;1.1 映射与函数&#10;1.2 数列的极限"
                  placeholderTextColor="#94A3B8"
                  multiline
                />

                <Pressable
                  style={[
                    styles.primaryBtn,
                    (!aiOnline || isUploadingSyllabus || !outlineContent.trim()) &&
                      styles.btnDisabled,
                  ]}
                  onPress={() => void handleUploadSyllabus()}
                  disabled={!aiOnline || isUploadingSyllabus || !outlineContent.trim()}
                >
                  <Text style={styles.primaryBtnText}>
                    {isUploadingSyllabus ? '结构化解析中…' : '上传并拆解 50 分钟任务'}
                  </Text>
                </Pressable>
              </View>

              {documents.length > 0 ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>已索引资料（{documents.length}）</Text>
                  {documents.map((doc) => (
                    <View key={doc.id} style={styles.docRow}>
                      <Text style={styles.docTitle}>{doc.filename}</Text>
                      <Text style={styles.docMeta}>
                        {doc.subject} · {doc.chunkCount} 检索块
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              <View style={styles.card}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={styles.cardTitle}>任务池（{syllabusItems.length}）</Text>
                  <Text style={styles.helperText}>
                    已勾选 {selectedSyllabusIds.length} 项用于智能排课
                  </Text>
                </View>

                {syllabusItems.length === 0 ? (
                  <Text style={styles.emptyBody}>
                    {aiOnline
                      ? '暂无大纲任务，可在上方粘贴 Markdown/TXT 学习目录上传，或点击「刷新任务池」。'
                      : 'AI 引擎未连接时无法同步服务端任务池。'}
                  </Text>
                ) : (
                  syllabusItems.map((item) => {
                    const badge = SYLLABUS_STATUS_BADGE[item.status];
                    const selected = selectedSyllabusIds.includes(item.id);
                    const isUpdating = updatingItemId === item.id;

                    return (
                      <View key={item.id} style={styles.syllabusRow}>
                        <Pressable
                          style={[
                            styles.selectBox,
                            selected && styles.selectBoxActive,
                          ]}
                          onPress={() => toggleSelectSyllabusItem(item.id)}
                        >
                          <Text style={styles.selectBoxText}>{selected ? '✓' : ''}</Text>
                        </Pressable>

                        <View style={styles.syllabusMain}>
                          <Text style={styles.syllabusTitle}>{item.title}</Text>
                          <Text style={styles.syllabusMeta}>
                            {item.subject} · 预计 {item.estimatedLessons} 节(50m) · 来源：
                            {item.sourceRef || '默认章节'}
                          </Text>
                        </View>

                        <Pressable
                          style={[
                            styles.statusPill,
                            { backgroundColor: badge.bg },
                            (!aiOnline || isUpdating) && styles.btnDisabled,
                          ]}
                          onPress={() => void handleToggleItemStatus(item)}
                          disabled={!aiOnline || isUpdating}
                        >
                          <Text style={[styles.statusPillText, { color: badge.fg }]}>
                            {isUpdating ? '更新…' : badge.label}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })
                )}
              </View>
            </>
          ) : null}

          {subView === 'reflection' ? (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>本周自律复盘</Text>
                <Text style={styles.helperText}>
                  将本地近 7 天共 {recentLogs.length} 条课堂打卡记录与当前作息课表提交 AI
                  引擎聚合分析，生成确定性指标与下周微调建议。
                </Text>

                {recentLogs.length < 3 ? (
                  <View style={styles.lowDataCard}>
                    <Text style={styles.lowDataText}>
                      当前本地打卡样本仅 {recentLogs.length} 条（少于 3 条），后端将进入
                      lowDataMode 保守模式：仅给出引导建议，不强制修改下周课表。
                    </Text>
                  </View>
                ) : null}

                <Pressable
                  style={[
                    styles.primaryBtn,
                    (!aiOnline || isLoadingReflection) && styles.btnDisabled,
                  ]}
                  onPress={() => void handleGenerateReflection()}
                  disabled={!aiOnline || isLoadingReflection}
                >
                  <Text style={styles.primaryBtnText}>
                    {isLoadingReflection ? '复盘分析中…' : '生成本周自律复盘'}
                  </Text>
                </Pressable>
              </View>

              {reflection ? (
                <View style={styles.card}>
                  {reflection.lowDataMode ? (
                    <View style={styles.lowDataCard}>
                      <Text style={styles.lowDataText}>
                        低样本提示（lowDataMode）：记录满 3 节课后将解锁更精准的时段瓶颈定位与自动调课建议。
                      </Text>
                    </View>
                  ) : null}

                  <View style={styles.metricsGrid}>
                    <View style={styles.metricBox}>
                      <Text style={styles.metricLabel}>已记录课时</Text>
                      <Text style={styles.metricValue}>
                        {reflection.metrics.totalLogged} 节
                      </Text>
                    </View>
                    <View style={styles.metricBox}>
                      <Text style={styles.metricLabel}>完成率</Text>
                      <Text style={[styles.metricValue, { color: '#0F766E' }]}>
                        {formatPercent(reflection.metrics.completionRate)}
                      </Text>
                    </View>
                    <View style={styles.metricBox}>
                      <Text style={styles.metricLabel}>准点率</Text>
                      <Text style={[styles.metricValue, { color: '#2563EB' }]}>
                        {formatPercent(reflection.metrics.onTimeRate)}
                      </Text>
                    </View>
                    <View style={styles.metricBox}>
                      <Text style={styles.metricLabel}>最佳 / 最弱节次</Text>
                      <Text style={styles.metricValue}>
                        {reflection.metrics.bestSlotIndex ?? '-'} /{' '}
                        {reflection.metrics.worstSlotIndex ?? '-'}
                      </Text>
                    </View>
                  </View>

                  {reflection.metrics.overloadSubjects.length > 0 ? (
                    <Text style={styles.overloadText}>
                      高负荷预警科目：{reflection.metrics.overloadSubjects.join('、')}
                    </Text>
                  ) : null}

                  <Text style={styles.sectionSubTitle}>复盘总结</Text>
                  <Text style={styles.summaryBody}>{reflection.summary}</Text>

                  {reflection.insights.length > 0 ? (
                    <>
                      <Text style={styles.sectionSubTitle}>关键洞察</Text>
                      {reflection.insights.map((ins, idx) => (
                        <Text key={`ins_${idx}`} style={styles.bulletLine}>
                          • {ins}
                        </Text>
                      ))}
                    </>
                  ) : null}

                  {reflection.recommendedActions.length > 0 ? (
                    <>
                      <Text style={styles.sectionSubTitle}>下周行动建议</Text>
                      {reflection.recommendedActions.map((act, idx) => (
                        <Text key={`act_${idx}`} style={styles.bulletLine}>
                          • {act}
                        </Text>
                      ))}
                    </>
                  ) : null}

                  {reflection.completedSyllabusCandidates.length > 0 ? (
                    <Text style={styles.candidateText}>
                      可标记为已完成的大纲条目：
                      {reflection.completedSyllabusCandidates
                        .map((id) => syllabusItems.find((item) => item.id === id)?.title ?? id)
                        .join('、')}
                    </Text>
                  ) : null}

                  {reflection.adjustmentProposal ? (
                    <Pressable
                      style={styles.previewDiffBtn}
                      onPress={() => {
                        setModalError(null);
                        setPreviewTarget({ proposal: reflection.adjustmentProposal! });
                      }}
                    >
                      <Text style={styles.previewDiffBtnText}>预览下周调课提案</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <ScheduleDiffModal
        visible={previewTarget !== null}
        proposal={previewTarget?.proposal ?? null}
        isApplying={isApplyingProposal}
        errorMessage={modalError}
        onConfirm={handleConfirmProposal}
        onCancel={() => {
          if (!isApplyingProposal) {
            setModalError(null);
            setPreviewTarget(null);
          }
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F5F6F2',
  },
  flexOne: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
    backgroundColor: '#F5F6F2',
    gap: 8,
  },
  headerTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  headerTitleWrap: {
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
  },
  refreshBtn: {
    backgroundColor: '#14332B',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
  },
  refreshBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  statusRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  healthBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  healthBadgeOnline: {
    backgroundColor: '#DCFCE7',
  },
  healthBadgeOffline: {
    backgroundColor: '#E2E8F0',
  },
  healthDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  healthBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  healthTextOnline: {
    color: '#166534',
  },
  healthTextOffline: {
    color: '#475569',
  },
  undoPillBtn: {
    backgroundColor: '#FEF3C7',
    borderWidth: 1,
    borderColor: '#F59E0B',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  undoPillText: {
    color: '#92400E',
    fontSize: 12,
    fontWeight: '700',
  },
  offlineBanner: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  offlineBannerText: {
    color: '#92400E',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  errorBannerText: {
    flex: 1,
    color: '#991B1B',
    fontSize: 12,
    fontWeight: '600',
  },
  bannerDismissBtn: {
    backgroundColor: '#FEE2E2',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  bannerDismissText: {
    color: '#991B1B',
    fontSize: 11,
    fontWeight: '700',
  },
  warningBanner: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  warningBannerText: {
    flex: 1,
    color: '#92400E',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  warningDismissBtn: {
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  warningDismissText: {
    color: '#92400E',
    fontSize: 11,
    fontWeight: '700',
  },
  noticeBanner: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  noticeBannerText: {
    flex: 1,
    color: '#065F46',
    fontSize: 12,
    fontWeight: '600',
  },
  noticeDismissBtn: {
    backgroundColor: '#D1FAE5',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  noticeDismissText: {
    color: '#065F46',
    fontSize: 11,
    fontWeight: '700',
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
  segmentText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  segmentTextActive: {
    color: '#14332B',
    fontWeight: '700',
  },
  scrollContent: {
    padding: 16,
    paddingTop: 6,
    paddingBottom: 32,
    gap: 12,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 14,
    gap: 10,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  modeHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  modeSwitch: {
    flexDirection: 'row',
    backgroundColor: '#F1F5F9',
    borderRadius: 9,
    padding: 3,
    gap: 2,
  },
  modeBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 7,
  },
  modeBtnActive: {
    backgroundColor: '#14332B',
  },
  modeBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  modeBtnTextActive: {
    color: '#FFFFFF',
  },
  clearChatBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
  },
  clearChatText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  helperText: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 17,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  presetChip: {
    backgroundColor: '#F0FDFA',
    borderWidth: 1,
    borderColor: '#99F6E4',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  presetChipText: {
    fontSize: 11,
    color: '#115E59',
    fontWeight: '600',
  },
  promptInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
    minHeight: 74,
    textAlignVertical: 'top',
  },
  primaryBtn: {
    backgroundColor: '#0F766E',
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  secondarySmallBtn: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  secondarySmallBtnText: {
    color: '#334155',
    fontSize: 12,
    fontWeight: '600',
  },
  btnDisabled: {
    opacity: 0.45,
  },
  streamCard: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    padding: 10,
    gap: 4,
  },
  streamTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F766E',
  },
  streamLine: {
    fontSize: 12,
    color: '#334155',
    lineHeight: 17,
  },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 16,
    gap: 6,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E293B',
  },
  emptyBody: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 18,
  },
  msgCard: {
    borderRadius: 13,
    padding: 12,
    borderWidth: 1,
    gap: 6,
  },
  msgCardUser: {
    backgroundColor: '#F0FDFA',
    borderColor: '#99F6E4',
  },
  msgCardAssistant: {
    backgroundColor: '#FFFFFF',
    borderColor: '#E2E8F0',
  },
  msgRole: {
    fontSize: 11,
    fontWeight: '700',
    color: '#0F766E',
  },
  msgText: {
    fontSize: 13,
    color: '#0F172A',
    lineHeight: 19,
  },
  proposalInlineBox: {
    marginTop: 4,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  proposalInlineMeta: {
    flex: 1,
    fontSize: 12,
    color: '#475569',
    fontWeight: '600',
  },
  previewDiffBtn: {
    backgroundColor: '#14332B',
    borderRadius: 9,
    paddingHorizontal: 13,
    paddingVertical: 8,
    alignItems: 'center',
  },
  previewDiffBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  snapshotCard: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 12,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  snapshotInfo: {
    flex: 1,
    gap: 2,
  },
  snapshotTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#92400E',
  },
  snapshotMeta: {
    fontSize: 12,
    color: '#B45309',
  },
  snapshotUndoBtn: {
    backgroundColor: '#D97706',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  snapshotUndoText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  rowInputs: {
    flexDirection: 'row',
    gap: 10,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
    marginBottom: 4,
  },
  inputField: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    color: '#0F172A',
  },
  outlineInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    color: '#0F172A',
    minHeight: 110,
    textAlignVertical: 'top',
  },
  docRow: {
    backgroundColor: '#F8FAFC',
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  docTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    color: '#0F172A',
  },
  docMeta: {
    fontSize: 11,
    color: '#64748B',
  },
  syllabusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    padding: 10,
  },
  selectBox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: '#94A3B8',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
  },
  selectBoxActive: {
    backgroundColor: '#0F766E',
    borderColor: '#0F766E',
  },
  selectBoxText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  syllabusMain: {
    flex: 1,
    gap: 2,
  },
  syllabusTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0F172A',
  },
  syllabusMeta: {
    fontSize: 11,
    color: '#64748B',
  },
  statusPill: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
  },
  statusPillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  lowDataCard: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    padding: 10,
  },
  lowDataText: {
    fontSize: 12,
    color: '#92400E',
    lineHeight: 17,
  },
  metricsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  metricBox: {
    flexBasis: '46%',
    flexGrow: 1,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    padding: 10,
    gap: 2,
  },
  metricLabel: {
    fontSize: 11,
    color: '#64748B',
    fontWeight: '600',
  },
  metricValue: {
    fontSize: 18,
    fontWeight: '700',
    color: '#0F172A',
    fontVariant: ['tabular-nums'],
  },
  overloadText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#B91C1C',
  },
  sectionSubTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginTop: 4,
  },
  summaryBody: {
    fontSize: 13,
    color: '#0F172A',
    lineHeight: 19,
  },
  bulletLine: {
    fontSize: 12,
    color: '#334155',
    lineHeight: 18,
  },
  candidateText: {
    fontSize: 12,
    color: '#0F766E',
    fontWeight: '600',
  },
});

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PermissionChecklist } from '../components/PermissionChecklist';
import { BellSoundId } from '../domain/types';
import { BELL_CHANNELS } from '../services/bellScheduler';
import { createExpoAudioPlayer } from '../services/foregroundBell';
import {
  DEFAULT_BACKEND_URL,
  formatLocalDateStr,
  useAppStore,
} from '../store/useAppStore';

interface SoundAuditionItem {
  id: BellSoundId;
  title: string;
  description: string;
}

const AUDITION_SOUNDS: readonly SoundAuditionItem[] = [
  {
    id: 'class_start',
    title: BELL_CHANNELS.class_start.name,
    description: '早读与正课开始时触发（class_start.wav）',
  },
  {
    id: 'class_end',
    title: BELL_CHANNELS.class_end.name,
    description: '正课与早读结束时触发（class_end.wav）',
  },
  {
    id: 'prep_bell',
    title: BELL_CHANNELS.prep_bell.name,
    description: '07:00 起床与 13:50 午休结束提醒（prep_bell.wav）',
  },
  {
    id: 'gentle_chime',
    title: BELL_CHANNELS.gentle_chime.name,
    description: '日常作息轻柔过渡提醒（gentle_chime.wav）',
  },
];

/**
 * Settings screen covering holiday mute, bell sound auditioning,
 * Android reliability permission checklist, and Phase 2 AI backend URL config.
 */
export function SettingsScreen(): React.JSX.Element {
  const mutedDateStr = useAppStore((s) => s.mutedDateStr);
  const backendUrl = useAppStore((s) => s.backendUrl);
  const toggleMuteToday = useAppStore((s) => s.toggleMuteToday);
  const setBackendUrl = useAppStore((s) => s.setBackendUrl);

  const audioPlayer = useMemo(() => createExpoAudioPlayer(), []);

  const [isTogglingMute, setIsTogglingMute] = useState(false);
  const [muteError, setMuteError] = useState<string | null>(null);
  const [playingSound, setPlayingSound] = useState<BellSoundId | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState(backendUrl);
  const [urlFeedback, setUrlFeedback] = useState<string | null>(null);

  useEffect(() => {
    setUrlInput(backendUrl);
  }, [backendUrl]);

  const todayStr = formatLocalDateStr(new Date());
  const isMutedToday = mutedDateStr === todayStr;

  const handleToggleMute = async () => {
    if (isTogglingMute) {
      return;
    }
    setMuteError(null);
    setIsTogglingMute(true);
    try {
      await toggleMuteToday();
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setMuteError(`切换今日静音模式失败，请重试（${detail}）`);
    } finally {
      setIsTogglingMute(false);
    }
  };

  const handleAudition = async (soundId: BellSoundId) => {
    setAudioError(null);
    setPlayingSound(soundId);
    try {
      await audioPlayer.play(soundId);
    } catch {
      setAudioError(`试听 ${soundId} 失败，请检查设备媒体音量或运行环境。`);
    } finally {
      setPlayingSound((prev) => (prev === soundId ? null : prev));
    }
  };

  const handleSaveUrl = async () => {
    const trimmed = urlInput.trim();
    if (trimmed.length === 0) {
      setUrlFeedback('后端地址不能为空，已保留原配置。');
      return;
    }
    try {
      await setBackendUrl(trimmed);
      setUrlFeedback(`已保存阶段二后端地址：${trimmed}`);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setUrlFeedback(`保存后端地址失败（${detail}）`);
    }
  };

  const handleResetUrl = async () => {
    setUrlInput(DEFAULT_BACKEND_URL);
    try {
      await setBackendUrl(DEFAULT_BACKEND_URL);
      setUrlFeedback(`已恢复默认本地模拟地址：${DEFAULT_BACKEND_URL}`);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '未知错误';
      setUrlFeedback(`恢复默认地址失败（${detail}）`);
    }
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <Text style={styles.pageTitle}>设置与铃声</Text>
          <Text style={styles.pageSubtitle}>
            阶段一 100% 离线可用 · 铃声、权限自检与阶段二 AI 引擎预留
          </Text>
        </View>

        {/* Holiday mute toggle */}
        <View style={styles.card}>
          <View style={styles.switchRow}>
            <View style={styles.switchTextWrap}>
              <Text style={styles.cardTitle}>今日暂停打铃（放假模式）</Text>
              <Text style={styles.cardSubtitle}>
                {isMutedToday
                  ? `已开启（${todayStr}）：今日不再响铃，明日作息铃声自动保留`
                  : `未开启（${todayStr}）：按作息模板与课表准时响铃`}
              </Text>
            </View>
            <Switch
              value={isMutedToday}
              onValueChange={() => void handleToggleMute()}
              disabled={isTogglingMute}
              trackColor={{ false: '#CBD5E1', true: '#10B981' }}
              thumbColor={isMutedToday ? '#14332B' : '#FFFFFF'}
            />
          </View>
          {muteError ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorText}>{muteError}</Text>
            </View>
          ) : null}
        </View>

        {/* Bell sound auditions */}
        <View style={styles.card}>
          <View style={styles.sectionHeader}>
            <Text style={styles.cardTitle}>铃声试听（内置 4 类校园音效）</Text>
            <Text style={styles.cardSubtitle}>
              点击试听单次约 5~10 秒自定义铃声（前台通过 expo-av 播音）
            </Text>
          </View>

          {audioError ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorText}>{audioError}</Text>
            </View>
          ) : null}

          <View style={styles.soundList}>
            {AUDITION_SOUNDS.map((item) => {
              const isPlaying = playingSound === item.id;
              return (
                <View key={item.id} style={styles.soundRow}>
                  <View style={styles.soundInfo}>
                    <Text style={styles.soundTitle}>{item.title}</Text>
                    <Text style={styles.soundDesc}>{item.description}</Text>
                  </View>
                  <Pressable
                    style={[styles.auditionBtn, isPlaying && styles.auditionBtnActive]}
                    onPress={() => void handleAudition(item.id)}
                  >
                    <Text
                      style={[styles.auditionBtnText, isPlaying && styles.auditionBtnTextActive]}
                    >
                      {isPlaying ? '播放中…' : '试听'}
                    </Text>
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>

        {/* Android permissions & 2A reminder */}
        <PermissionChecklist />

        {/* Phase 2 AI backend URL configuration & placeholder */}
        <View style={styles.card}>
          <View style={styles.phase2HeaderRow}>
            <Text style={styles.cardTitle}>AI 引擎连接配置（阶段二预留）</Text>
            <View style={styles.offlineBadge}>
              <Text style={styles.offlineBadgeText}>阶段一纯离线运行</Text>
            </View>
          </View>

          <Text style={styles.phase2Note}>
            当前（阶段一）100% 本地离线运行：所有课表编辑、倒计时、打卡统计与精确打铃均存储在手机本地
            SQLite，无需启动后端。以下地址预留给阶段二连接本地 FastAPI AI 引擎。
          </Text>

          <Text style={styles.inputLabel}>Python FastAPI 后端地址</Text>
          <TextInput
            style={styles.urlInput}
            value={urlInput}
            onChangeText={(text) => {
              setUrlInput(text);
              if (urlFeedback) {
                setUrlFeedback(null);
              }
            }}
            placeholder={DEFAULT_BACKEND_URL}
            placeholderTextColor="#94A3B8"
            autoCapitalize="none"
            autoCorrect={false}
          />

          <View style={styles.urlBtnRow}>
            <Pressable style={styles.resetUrlBtn} onPress={() => void handleResetUrl()}>
              <Text style={styles.resetUrlBtnText}>恢复默认 (10.0.2.2)</Text>
            </Pressable>
            <Pressable style={styles.saveUrlBtn} onPress={() => void handleSaveUrl()}>
              <Text style={styles.saveUrlBtnText}>保存地址</Text>
            </Pressable>
          </View>

          {urlFeedback ? <Text style={styles.urlFeedback}>{urlFeedback}</Text> : null}

          <View style={styles.phase2PreviewCard}>
            <Text style={styles.phase2PreviewTitle}>✨ 阶段二「AI 助手」Tab 预留能力</Text>
            <Text style={styles.phase2PreviewBody}>
              • 考纲 / 教材 PDF 结构感知 RAG 拆解 50 分钟学习任务池{'\n'}
              • Plan → Verifier → Self-Repair 强约束智能排课{'\n'}
              • 自然语言调课（含 Diff 预览、快照写入与一键撤销）{'\n'}
              • 基于近 7 天出勤日志的周期自律复盘建议
            </Text>
          </View>
        </View>
      </ScrollView>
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
    gap: 14,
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
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  switchTextWrap: {
    flex: 1,
    gap: 3,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  cardSubtitle: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 17,
  },
  sectionHeader: {
    gap: 2,
  },
  errorBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 8,
    padding: 9,
  },
  errorText: {
    color: '#991B1B',
    fontSize: 12,
  },
  soundList: {
    gap: 8,
  },
  soundRow: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  soundInfo: {
    flex: 1,
    gap: 2,
  },
  soundTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E293B',
  },
  soundDesc: {
    fontSize: 12,
    color: '#64748B',
  },
  auditionBtn: {
    backgroundColor: '#14332B',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  auditionBtnActive: {
    backgroundColor: '#0F766E',
  },
  auditionBtnText: {
    color: '#F8FAFC',
    fontSize: 12,
    fontWeight: '700',
  },
  auditionBtnTextActive: {
    color: '#ECFDF5',
  },
  phase2HeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  offlineBadge: {
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  offlineBadgeText: {
    color: '#166534',
    fontSize: 11,
    fontWeight: '700',
  },
  phase2Note: {
    fontSize: 12,
    color: '#475569',
    lineHeight: 18,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
  },
  urlInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
    color: '#0F172A',
  },
  urlBtnRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  resetUrlBtn: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 9,
  },
  resetUrlBtnText: {
    color: '#475569',
    fontSize: 12,
    fontWeight: '600',
  },
  saveUrlBtn: {
    backgroundColor: '#0F766E',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 9,
  },
  saveUrlBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  urlFeedback: {
    fontSize: 12,
    fontWeight: '600',
    color: '#0F766E',
  },
  phase2PreviewCard: {
    backgroundColor: '#F0FDFA',
    borderWidth: 1,
    borderColor: '#99F6E4',
    borderRadius: 10,
    padding: 12,
    gap: 4,
    marginTop: 4,
  },
  phase2PreviewTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#115E59',
  },
  phase2PreviewBody: {
    fontSize: 12,
    color: '#134E4A',
    lineHeight: 19,
  },
});

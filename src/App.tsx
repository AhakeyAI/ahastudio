import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes } from 'react';
import { Database, Mic, MicOff, RotateCw, Settings, Volume2, VolumeX } from 'lucide-react';
import { LocalTerminalWorkspace, type QuickStartControl } from './components/LocalTerminalWorkspace';
import type { QuickStartSettingsFocus } from './components/onboarding/QuickStartView';
import type { SettingsTarget } from './components/settings/SettingsContent';
import { onboardingClient } from './lib/onboarding-client';
import { AppUpdateBanner } from './components/AppUpdateBanner';
import { OrchestrationPersistenceBanner } from './components/OrchestrationPersistenceBanner';
import { RecoverableErrorBoundary } from './components/RecoverableErrorBoundary';
import type { VoiceLockController } from './components/VoiceInputSettingsPanel';
import { formatShortcut, Tooltip, TooltipContent, TooltipTrigger } from './components/ui';
import { composerTargets } from './lib/composer-targets';
import { toast } from './lib/toast';
import type { SettingsSection } from './types';
import { useAsr } from './hooks/useAsr';
import { useSpacebarMute } from './hooks/useSpacebarMute';
import { useStageWindows } from './hooks/useStageWindows';
import { useVoiceLock } from './hooks/useVoiceLock';
import { useVoiceInputPreferences } from './hooks/useVoiceInputPreferences';

const LazyProfileSearchDialog = lazy(() =>
  import('./components/ProfileSearchDialog').then((m) => ({ default: m.ProfileSearchDialog })),
);
const LazyEmbeddedSettingsView = lazy(() =>
  import('./components/EmbeddedSettingsView').then((m) => ({ default: m.EmbeddedSettingsView })),
);

function VoiceIconButton({
  label,
  tooltipSide = 'bottom',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tooltipSide?: 'top' | 'bottom' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} {...props} />
      </TooltipTrigger>
      <TooltipContent side={tooltipSide}>{label}</TooltipContent>
    </Tooltip>
  );
}

export function App() {
  const { windows, activeWindowId } = useStageWindows();
  const active = windows.find((w) => w.id === activeWindowId) ?? null;
  const activeRef = useRef(active);
  activeRef.current = active;

  const [micEnabled, setMicEnabled] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  const [settingsFocus, setSettingsFocus] = useState<SettingsTarget | null>(null);
  const onboarding = useSyncExternalStore(onboardingClient.subscribe, onboardingClient.getSnapshot);
  const [quickStartOpen, setQuickStartOpen] = useState(false);
  const setupPending = onboarding.snapshot.status === 'pending';

  // The guide opens by itself only when the main process says this run created the Profile.
  useEffect(() => {
    let cancelled = false;
    void onboardingClient.load().then((state) => {
      if (!cancelled && state.snapshot.autoShow) setQuickStartOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const speakingRef = useRef(false);
  const { preferences } = useVoiceInputPreferences();
  const voiceLock = useVoiceLock({
    muted: micMuted,
    setMuted: setMicMuted,
    setAiSpeaking: () => {},
    speakingRef,
  });

  useSpacebarMute({ enabled: micEnabled, muted: micMuted, setMuted: setMicMuted });

  // Bridge voice-lock enrollment commands from SettingsWindow <-> App mic pipeline.
  useEffect(() => {
    const unsub = window.vibeMeet.onVoiceLockEnrollCmd?.((cmd) => {
      if (cmd === 'start') {
        setMicEnabled(true);
        setMicMuted(false);
        voiceLock.handleStartEnrollment();
      } else {
        voiceLock.handleCancelEnrollment();
      }
    });
    return () => unsub?.();
  }, [voiceLock.handleStartEnrollment, voiceLock.handleCancelEnrollment]);

  useEffect(() => {
    window.vibeMeet.sendVoiceLockEnrollState?.({
      enrollment: voiceLock.enrollment,
      toast: voiceLock.enrollmentToast,
    });
  }, [voiceLock.enrollment, voiceLock.enrollmentToast]);

  // The embedded settings panel drives the same pipeline directly: an enrollment broadcast never
  // echoes back to the window that sent it, so the remote bridge would never see progress here.
  const embeddedVoiceLock = useMemo<VoiceLockController>(() => ({
    voiceLockEnabled: voiceLock.voiceLockEnabled,
    voicePrint: voiceLock.voicePrint,
    enrollment: voiceLock.enrollment,
    recentlyRejected: voiceLock.recentlyRejected,
    enrollmentToast: voiceLock.enrollmentToast,
    handleToggleVoiceLock: voiceLock.handleToggleVoiceLock,
    handleStartEnrollment: () => {
      setMicEnabled(true);
      setMicMuted(false);
      voiceLock.handleStartEnrollment();
    },
    handleCancelEnrollment: voiceLock.handleCancelEnrollment,
    handleClearEnrollment: voiceLock.handleClearEnrollment,
  }), [
    voiceLock.voiceLockEnabled, voiceLock.voicePrint, voiceLock.enrollment, voiceLock.recentlyRejected,
    voiceLock.enrollmentToast, voiceLock.handleToggleVoiceLock, voiceLock.handleStartEnrollment,
    voiceLock.handleCancelEnrollment, voiceLock.handleClearEnrollment,
  ]);

  const targetPaneId = active?.type === 'terminal' ? active.activeLeafId ?? active.id : null;
  const targetConversationId = active?.type === 'agent-session' ? active.id : null;
  const handleTranscript = useCallback(
    async (rawText: string) => {
      const cleaned = rawText.trim();
      if (!cleaned) return;
      let textToSend = cleaned;
      if (preferences.voicePolishEnabled) {
        try {
          const polished = await window.vibeMeet.polishAsrText(cleaned);
          if (polished.ok && polished.text) {
            textToSend = polished.text;
          }
        } catch { /* fall back to raw ASR transcript */ }
      }
      const target = activeRef.current;
      // A conversation tab gets the text in its composer for review; it is never sent automatically.
      if (targetConversationId && target?.id === targetConversationId) {
        const composer = composerTargets.get(targetConversationId);
        if (composer) {
          composer.append(textToSend);
          return;
        }
      }
      if (!targetPaneId || target?.type !== 'terminal' || (target.activeLeafId ?? target.id) !== targetPaneId) {
        toast.info(`语音识别：${textToSend}`);
        return;
      }
      const res = await window.vibeMeet.shellPty.input(`local-${targetPaneId}`, textToSend);
      if (!res.ok) {
        toast.error(res.error ?? '无法写入当前终端');
      }
    },
    [preferences.voicePolishEnabled, targetPaneId, targetConversationId],
  );

  const asr = useAsr({
    enabled: micEnabled,
    paused: micMuted && voiceLock.enrollment === null,
    lang: 'auto',
    voiceLockEnabled: voiceLock.voiceLockEnabled,
    voicePrintEmbedding: voiceLock.voicePrintEmbedding,
    tapSegment: voiceLock.handleEnrollmentSegment,
    onVoiceLockReject: () => {
      toast.info('声纹未匹配，已过滤此段语音');
    },
    onTranscript: (text) => {
      void handleTranscript(text);
    },
  });

  const handleToggleMic = useCallback(() => {
    if (!micEnabled) {
      setMicMuted(false);
      setMicEnabled(true);
    } else {
      setMicEnabled(false);
    }
  }, [micEnabled]);

  const openSettings = useCallback((section?: SettingsSection) => setSettingsSection((current) => section ?? current ?? 'appearance'), []);
  const closeSettings = useCallback(() => {
    setSettingsSection(null);
    setSettingsFocus(null);
  }, []);

  const openQuickStart = useCallback(() => {
    setSettingsSection(null);
    setSettingsFocus(null);
    setQuickStartOpen(true);
  }, []);
  const closeQuickStart = useCallback((reason: 'skip' | 'dismiss') => {
    setQuickStartOpen(false);
    // Only the pending first-run guide records anything; a skip ends it for good.
    if (onboardingClient.getSnapshot().snapshot.status === 'pending' || reason === 'dismiss') {
      void onboardingClient.report(reason === 'skip' ? 'skipped' : 'dismissed');
    }
  }, []);
  const finishQuickStart = useCallback((outcome: 'chat' | 'workstream' | 'terminal') => {
    setQuickStartOpen(false);
    if (onboardingClient.getSnapshot().snapshot.status === 'pending') void onboardingClient.report(outcome);
    else void onboardingClient.report('dismissed');
  }, []);
  const openSettingsFromQuickStart = useCallback((focus: QuickStartSettingsFocus) => {
    setSettingsFocus({ ...focus, nonce: Date.now() });
    setSettingsSection(focus.section);
  }, []);
  const quickStart = useMemo<QuickStartControl>(() => ({
    open: quickStartOpen,
    firstRun: setupPending,
    pending: setupPending,
    onOpen: openQuickStart,
    onClose: closeQuickStart,
    onFinished: finishQuickStart,
    onOpenSettings: openSettingsFromQuickStart,
  }), [quickStartOpen, setupPending, openQuickStart, closeQuickStart, finishQuickStart, openSettingsFromQuickStart]);

  // Surface ASR failures once as a toast instead of a permanent status line.
  useEffect(() => {
    if (micEnabled && asr.lastError) toast.error(asr.lastError);
  }, [micEnabled, asr.lastError]);

  // Off: only a quiet mic icon. On: a compact pill (listening / muted / connecting) plus controls.
  const pill = !micEnabled
    ? null
    : asr.lastError
      ? { tone: 'is-error', text: '语音出错' }
      : micMuted
        ? { tone: 'is-muted', text: '已静音' }
        : asr.listening
          ? { tone: 'is-ok', text: '聆听中' }
          : asr.mode === 'unavailable'
            ? { tone: 'is-error', text: 'ASR 不可用' }
            : { tone: '', text: '连接中…' };
  const pillDetail = !micEnabled ? ''
    : asr.lastError ?? (micMuted ? '按空格恢复' : asr.listening ? `${asr.mode === 'xfyun' ? '讯飞 ASR' : asr.mode} · 写入当前终端或对话输入框` : '正在连接麦克风');
  const settingsShortcut = formatShortcut(['Mod', ',']);

  const searchButton = window.vibeMeet?.profileSearch && (
    <VoiceIconButton className="terminal-sidebar-icon-btn" label="历史存储搜索" tooltipSide="top" onClick={() => setSearchOpen(true)}>
      <Database size={15} />
    </VoiceIconButton>
  );
  const sidebarFooter = (
    <>
      {searchButton}
      <VoiceIconButton
        label={`设置 (${settingsShortcut})`}
        tooltipSide="top"
        aria-pressed={Boolean(settingsSection)}
        className={`terminal-sidebar-icon-btn${settingsSection ? ' is-active' : ''}`}
        onClick={() => (settingsSection ? closeSettings() : openSettings())}
      >
        <Settings size={15} />
      </VoiceIconButton>

      <div className="terminal-sidebar-voice">
        {pill && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className={`terminal-toolbar-pill ${pill.tone}`} role="status" tabIndex={0}>
                <i className="terminal-toolbar-pill-dot" aria-hidden="true" />
                <span>{pill.text}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">{pillDetail}</TooltipContent>
          </Tooltip>
        )}

        {micEnabled && asr.retryable && (
          <VoiceIconButton
            label="重试连接麦克风与 ASR"
            tooltipSide="top"
            className="terminal-sidebar-icon-btn"
            onClick={asr.retry}
          >
            <RotateCw size={14} />
          </VoiceIconButton>
        )}

        {micEnabled && (
          <VoiceIconButton
            label={micMuted ? '取消静音 (空格)' : '静音 (空格)'}
            tooltipSide="top"
            className="terminal-sidebar-icon-btn"
            onClick={() => setMicMuted((prev) => !prev)}
          >
            {micMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </VoiceIconButton>
        )}

        <VoiceIconButton
          label={micEnabled ? '关闭语音输入' : '开启语音输入（写入当前终端或对话输入框）'}
          tooltipSide="top"
          onClick={handleToggleMic}
          aria-pressed={micEnabled}
          className={
            micEnabled
              ? `terminal-sidebar-icon-btn ${micMuted ? 'terminal-toolbar-mic-off' : 'terminal-toolbar-mic-active'}`
              : 'terminal-sidebar-icon-btn terminal-toolbar-mic-off'
          }
        >
          {micEnabled ? <Mic size={15} /> : <MicOff size={15} />}
        </VoiceIconButton>
      </div>
    </>
  );

  const toolbarExtra = (
    <div className="terminal-toolbar-voice">
      {pill && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className={`terminal-toolbar-pill ${pill.tone}`} role="status" tabIndex={0}>
              <i className="terminal-toolbar-pill-dot" aria-hidden="true" />
              {pill.text}
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">{pillDetail}</TooltipContent>
        </Tooltip>
      )}

      {micEnabled && asr.retryable && (
        <VoiceIconButton label="重试连接麦克风与 ASR" onClick={asr.retry}>
          <RotateCw size={14} />
        </VoiceIconButton>
      )}

      {micEnabled && (
        <VoiceIconButton
          label={micMuted ? '取消静音 (空格)' : '静音 (空格)'}
          onClick={() => setMicMuted((prev) => !prev)}
        >
          {micMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
        </VoiceIconButton>
      )}

      <VoiceIconButton
        label={micEnabled ? '关闭语音输入' : '开启语音输入（写入当前终端或对话输入框）'}
        onClick={handleToggleMic}
        aria-pressed={micEnabled}
        className={micEnabled && !micMuted ? 'terminal-toolbar-mic-active' : 'terminal-toolbar-mic-off'}
      >
        {micEnabled ? <Mic size={15} /> : <MicOff size={15} />}
      </VoiceIconButton>

      {searchButton}
      <VoiceIconButton
        label={`设置 (${settingsShortcut})`}
        aria-pressed={Boolean(settingsSection)}
        className={settingsSection ? 'is-active' : undefined}
        onClick={() => (settingsSection ? closeSettings() : openSettings())}
      >
        <Settings size={15} />
      </VoiceIconButton>
    </div>
  );
  return (
    <>
      <OrchestrationPersistenceBanner />
      <AppUpdateBanner onOpenUpdates={() => setSettingsSection('updates')} />
      {searchOpen && (
        <Suspense fallback={null}>
          <LazyProfileSearchDialog onClose={() => setSearchOpen(false)} />
        </Suspense>
      )}
      <LocalTerminalWorkspace
        sidebarFooter={sidebarFooter}
        toolbarExtra={toolbarExtra}
        onOpenSettings={openSettings}
        onCloseOverlay={closeSettings}
        quickStart={quickStart}
        overlay={settingsSection ? (
          <RecoverableErrorBoundary boundaryId="embedded-settings" resetKey={settingsSection} title="设置页面出现了问题" className="is-fill">
            <Suspense fallback={null}>
              <LazyEmbeddedSettingsView
                section={settingsSection}
                onSectionChange={setSettingsSection}
                onClose={closeSettings}
                voiceLock={embeddedVoiceLock}
                focus={settingsFocus}
                onOpenQuickStart={openQuickStart}
                {...(quickStartOpen ? { backLabel: '返回快速开始' } : {})}
              />
            </Suspense>
          </RecoverableErrorBoundary>
        ) : null}
      />
    </>
  );
}

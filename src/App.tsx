import { useCallback, useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes } from 'react';
import { Mic, MicOff, RotateCw, Settings, Volume2, VolumeX } from 'lucide-react';
import { LocalTerminalWorkspace } from './components/LocalTerminalWorkspace';
import { OrchestrationPersistenceBanner } from './components/OrchestrationPersistenceBanner';
import { EmbeddedSettingsView } from './components/EmbeddedSettingsView';
import { VoiceButtonHud } from './components/VoiceButtonHud';
import type { VoiceLockController } from './components/VoiceInputSettingsPanel';
import { formatShortcut, Tooltip, TooltipContent, TooltipTrigger } from './components/ui';
import { composerTargets } from './lib/composer-targets';
import { toast } from './lib/toast';
import type { SettingsSection } from './types';
import { useAsr } from './hooks/useAsr';
import { useSpacebarMute } from './hooks/useSpacebarMute';
import { useStageWindows } from './hooks/useStageWindows';
import { useVoiceButton } from './hooks/useVoiceButton';
import type { VoiceButtonMode } from './lib/voice-button-modes';
import { useVoiceLock } from './hooks/useVoiceLock';
import { useVoiceInputPreferences } from './hooks/useVoiceInputPreferences';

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
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);

  const speakingRef = useRef(false);
  const { preferences } = useVoiceInputPreferences();
  const voiceButtonModeRef = useRef<VoiceButtonMode>('idle');
  const callAutoSendRef = useRef(preferences.voiceButtonCallAutoSend);
  callAutoSendRef.current = preferences.voiceButtonCallAutoSend;
  // Transcripts still being polished / written; a push-to-talk send waits for them.
  const pendingDeliveriesRef = useRef(new Set<Promise<void>>());
  const pttTerminalWritesRef = useRef(0);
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
      // Dictation lands in the composer for review and is never sent automatically, except in the
      // hardware voice button's call mode, which the person started to talk to the agent hands-free.
      const autoSend = callAutoSendRef.current && voiceButtonModeRef.current === 'call';
      if (targetConversationId && target?.id === targetConversationId) {
        const composer = composerTargets.get(targetConversationId);
        if (composer) {
          composer.append(textToSend);
          if (autoSend) composer.submit?.();
          return;
        }
      }
      if (!targetPaneId || target?.type !== 'terminal' || (target.activeLeafId ?? target.id) !== targetPaneId) {
        toast.info(`语音识别：${textToSend}`);
        return;
      }
      if (voiceButtonModeRef.current === 'ptt') pttTerminalWritesRef.current += 1;
      const res = await window.vibeMeet.shellPty.input(`local-${targetPaneId}`, autoSend ? `${textToSend}\r` : textToSend);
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
      const delivery = handleTranscript(text);
      pendingDeliveriesRef.current.add(delivery);
      void delivery.finally(() => pendingDeliveriesRef.current.delete(delivery));
    },
  });

  const flushSegmentRef = useRef(asr.flushSegment);
  flushSegmentRef.current = asr.flushSegment;
  // Push-to-talk release: close the sentence still being spoken, wait for its text to land, then
  // send it the way Enter would.
  const sendVoiceMessage = useCallback(async () => {
    await flushSegmentRef.current();
    await Promise.allSettled([...pendingDeliveriesRef.current]);
    const target = activeRef.current;
    if (target?.type === 'agent-session') {
      composerTargets.get(target.id)?.submit?.();
    } else if (target?.type === 'terminal' && pttTerminalWritesRef.current > 0) {
      await window.vibeMeet.shellPty.input(`local-${target.activeLeafId ?? target.id}`, '\r');
    }
  }, []);

  const interruptActive = useCallback(() => {
    const target = activeRef.current;
    if (target?.type === 'agent-session') {
      composerTargets.get(target.id)?.interrupt?.();
    } else if (target?.type === 'terminal') {
      // Esc stops the reply in the Claude Code / Codex CLIs without exiting them.
      void window.vibeMeet.shellPty.input(`local-${target.activeLeafId ?? target.id}`, '\u001b');
    }
  }, []);

  const voiceButton = useVoiceButton({
    micEnabled,
    micMuted,
    setMicEnabled,
    setMicMuted,
    send: sendVoiceMessage,
    interrupt: interruptActive,
    onModeChange: (mode) => {
      voiceButtonModeRef.current = mode;
      if (mode === 'ptt') pttTerminalWritesRef.current = 0;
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

  const openSettings = useCallback(() => setSettingsSection((current) => current ?? 'appearance'), []);
  const closeSettings = useCallback(() => setSettingsSection(null), []);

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

  const sidebarFooter = (
    <>
      <VoiceIconButton
        label={`设置 (${settingsShortcut})`}
        tooltipSide="top"
        aria-pressed={Boolean(settingsSection)}
        className={`terminal-sidebar-util-btn${settingsSection ? ' is-active' : ''}`}
        onClick={() => (settingsSection ? closeSettings() : openSettings())}
      >
        <Settings size={15} />
        <span>设置</span>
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
              : 'terminal-sidebar-util-btn terminal-toolbar-mic-off'
          }
        >
          {micEnabled ? <Mic size={15} /> : <MicOff size={15} />}
          {!micEnabled && <span>语音</span>}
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
      <VoiceButtonHud status={voiceButton} callAutoSend={preferences.voiceButtonCallAutoSend} />
      <LocalTerminalWorkspace
        sidebarFooter={sidebarFooter}
        toolbarExtra={toolbarExtra}
        onOpenSettings={openSettings}
        onCloseOverlay={closeSettings}
        overlay={settingsSection ? (
          <EmbeddedSettingsView
            section={settingsSection}
            onSectionChange={setSettingsSection}
            onClose={closeSettings}
            voiceLock={embeddedVoiceLock}
          />
        ) : null}
      />
    </>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, RotateCw, Settings, Volume2, VolumeX } from 'lucide-react';
import { LocalTerminalWorkspace } from './components/LocalTerminalWorkspace';
import { OrchestrationPersistenceBanner } from './components/OrchestrationPersistenceBanner';
import { useAsr } from './hooks/useAsr';
import { useSpacebarMute } from './hooks/useSpacebarMute';
import { useStageWindows } from './hooks/useStageWindows';
import { useVoiceLock } from './hooks/useVoiceLock';
import { useVoiceInputPreferences } from './hooks/useVoiceInputPreferences';

export function App() {
  const { windows, activeWindowId } = useStageWindows();
  const active = windows.find((w) => w.id === activeWindowId) ?? null;
  const activeRef = useRef(active);
  activeRef.current = active;

  const [micEnabled, setMicEnabled] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [savedTranscripts, setSavedTranscripts] = useState<{ id: string; ptyId: string; text: string }[]>([]);

  const speakingRef = useRef(false);
  const { preferences } = useVoiceInputPreferences();
  const voiceLock = useVoiceLock({
    muted: micMuted,
    setMuted: setMicMuted,
    setAiSpeaking: () => {},
    speakingRef,
  });

  useSpacebarMute(micEnabled, () => setMicMuted((prev) => !prev));

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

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

  const handleTranscript = useCallback(
    async (rawText: string, remotePane?: string) => {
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
      if (!remotePane && (!target || target.type !== 'terminal')) {
        setNotice(`语音识别：${textToSend}`);
        return;
      }
      const ptyId = remotePane ?? `local-${target?.activeLeafId ?? target?.id}`;
      const res = await window.vibeMeet.shellPty.input(ptyId, textToSend);
      if (!res.ok) {
        setNotice(res.error ?? '无法写入当前终端');
        if (res.error === '需要先接管') {
          setSavedTranscripts(items => [...items, { id: crypto.randomUUID(), ptyId, text: textToSend }]);
        }
      }
    },
    [preferences.voicePolishEnabled],
  );

  const asr = useAsr({
    enabled: micEnabled,
    paused: micMuted && voiceLock.enrollment === null,
    lang: 'auto',
    voiceLockEnabled: voiceLock.voiceLockEnabled,
    voicePrintEmbedding: voiceLock.voicePrintEmbedding,
    tapSegment: voiceLock.handleEnrollmentSegment,
    onVoiceLockReject: () => {
      setNotice('声纹未匹配，已过滤此段语音');
    },
    onTranscript: (text) => {
      void handleTranscript(text);
    },
    onSegmentStart: () => {
      const target = activeRef.current;
      const paneId = target?.type === 'terminal' ? `local-${target.activeLeafId ?? target.id}` : undefined;
      const id = crypto.randomUUID();
      const collaboration = window.vibeMeet.collaboration;
      const registered = paneId ? collaboration.beginTranscript({ ptyId: paneId, id }).catch(() => false) : Promise.resolve(false);
      return text => {
        void registered.then(async remote => {
          try {
            if (text) await handleTranscript(text, remote ? paneId : undefined);
          } finally {
            if (remote) await collaboration.finishTranscript(id);
          }
        }).catch(error => setNotice(error instanceof Error ? error.message : String(error)));
      };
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

  const statusText = notice
    ? notice
    : !micEnabled
      ? '语音输入关闭'
      : asr.lastError
        ? asr.lastError
        : micMuted
          ? '已静音 (按空格恢复)'
          : asr.listening
            ? `聆听中 · ${asr.mode === 'xfyun' ? '讯飞 ASR' : asr.mode}`
            : asr.mode === 'unavailable'
              ? 'ASR 不可用'
              : '正在连接麦克风…';

  const statusToneClass = asr.lastError
    ? 'is-error'
    : asr.listening && !micMuted
      ? 'is-ok'
      : '';

  const toolbarExtra = (
    <div className="terminal-toolbar-voice">
      <span
        className={`terminal-toolbar-status ${statusToneClass}`}
        title={statusText}
      >
        {statusText}
      </span>
      {savedTranscripts.length > 0 && (
        <button type="button" title={savedTranscripts[0].text} onClick={() => {
          const saved = savedTranscripts[0];
          void window.vibeMeet.shellPty.input(saved.ptyId, saved.text).then(result => {
            if (result.ok) setSavedTranscripts(items => items.filter(item => item.id !== saved.id));
            else setNotice(result.error ?? '无法写入目标终端');
          });
        }}>发送保留转写 ({savedTranscripts.length})</button>
      )}

      {micEnabled && asr.retryable && (
        <button type="button" onClick={asr.retry} title="重试连接麦克风与 ASR" aria-label="重试语音连接">
          <RotateCw size={15} />
        </button>
      )}

      {micEnabled && (
        <button
          type="button"
          onClick={() => setMicMuted((prev) => !prev)}
          title={micMuted ? '取消静音 (空格)' : '静音 (空格)'}
          aria-label={micMuted ? '取消静音' : '静音'}
        >
          {micMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
      )}

      <button
        type="button"
        onClick={handleToggleMic}
        title={micEnabled ? '关闭语音输入' : '开启语音输入 (写入当前终端)'}
        aria-label={micEnabled ? '关闭语音输入' : '开启语音输入'}
        className={micEnabled && !micMuted ? 'terminal-toolbar-mic-active' : undefined}
      >
        {micEnabled ? <Mic size={16} /> : <MicOff size={16} />}
      </button>

      <button
        type="button"
        onClick={() => void window.vibeMeet.settingsWindow.open()}
        title="应用设置"
        aria-label="应用设置"
      >
        <Settings size={16} />
      </button>
    </div>
  );

  return (
    <>
      <OrchestrationPersistenceBanner />
      <LocalTerminalWorkspace toolbarExtra={toolbarExtra} />
    </>
  );
}

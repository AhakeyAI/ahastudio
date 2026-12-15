import { useEffect, useRef, useState } from 'react';
import { Mic, Send } from 'lucide-react';
import { subscribeMicLevel } from '../lib/mic-level';
import type { VoiceButtonStatus } from '../hooks/useVoiceButton';
import './voice-button-hud.css';

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function HudMeter() {
  const fillRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let frame = 0;
    let latest = 0;
    const unsubscribe = subscribeMicLevel((level) => {
      latest = level;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (fillRef.current) fillRef.current.style.transform = `scaleX(${Math.min(1, latest * 1.4)})`;
      });
    });
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <span className="voice-button-hud-meter" aria-hidden="true">
      <span ref={fillRef} className="voice-button-hud-meter-fill" />
    </span>
  );
}

/**
 * On-screen status for the hardware voice button. The device has no indicator light, so this is the
 * only place the person sees that a call or push-to-talk is live.
 */
export function VoiceButtonHud({ status, callAutoSend }: { status: VoiceButtonStatus; callAutoSend: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  const live = status.mode !== 'idle';
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, status.modeSince]);

  if (!live && !status.sending) return null;

  const view = status.mode === 'call'
    ? {
      tone: 'is-call',
      title: '通话中',
      hint: callAutoSend ? '说完一句自动发送 · 短按结束通话' : '识别结果写入输入框 · 短按结束通话',
    }
    : status.mode === 'ptt'
      ? { tone: 'is-ptt', title: '按住说话', hint: '松开即发送' }
      : { tone: 'is-sending', title: '正在发送…', hint: '' };

  return (
    <div className={`voice-button-hud ${view.tone}`} role="status" aria-live="polite">
      {status.mode === 'idle' ? <Send size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
      <span className="voice-button-hud-title">{view.title}</span>
      {live && status.modeSince !== null && (
        <span className="voice-button-hud-timer">{formatElapsed(now - status.modeSince)}</span>
      )}
      {live && <HudMeter />}
      {view.hint && <span className="voice-button-hud-hint">{view.hint}</span>}
    </div>
  );
}

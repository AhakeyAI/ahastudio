import { useEffect, useMemo, useRef, useState } from 'react';
import {
  encodeGetInfo,
  encodeHeartbeat,
  isVoiceButtonHid,
  parseVoiceButtonReport,
  VOICE_BUTTON_HEARTBEAT_MS,
  type VoiceButtonHostState,
} from '../lib/voice-button-protocol';
import {
  createGestureRecognizer,
  INITIAL_VOICE_BUTTON_STATE,
  reduceVoiceButton,
  VOICE_BUTTON_STANDBY_RELEASE_MS,
  type GestureRecognizer,
  type VoiceButtonEffect,
  type VoiceButtonEvent,
  type VoiceButtonMode,
} from '../lib/voice-button-modes';

declare global {
  interface Window {
    /** Dev builds only: drives the voice button without hardware (`down()` / `up()`). */
    __ahaVoiceButton?: { down: () => void; up: () => void };
  }
}

interface UseVoiceButtonOptions {
  micEnabled: boolean;
  micMuted: boolean;
  setMicEnabled: (enabled: boolean) => void;
  setMicMuted: (muted: boolean) => void;
  /** Finishes the sentence in flight and sends the composed message. Must start flushing synchronously. */
  send: () => Promise<void>;
  interrupt: () => void;
  /** Called synchronously on every mode change, before React re-renders. */
  onModeChange?: (mode: VoiceButtonMode) => void;
}

export interface VoiceButtonStatus {
  connected: boolean;
  deviceName: string | null;
  firmware: string | null;
  mode: VoiceButtonMode;
  sending: boolean;
  /** When the current call or push-to-talk started (ms epoch); null when idle. */
  modeSince: number | null;
}

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
  clearTimeout: (handle: unknown) => window.clearTimeout(handle as number),
};

/**
 * Connects the AhaKey hardware voice button over WebHID and turns its presses into microphone
 * modes (see `voice-button-modes.ts`). Heartbeats tell the firmware AhaStudio is listening, so it
 * sends vendor events instead of its Win+H keyboard fallback.
 */
export function useVoiceButton(options: UseVoiceButtonOptions): VoiceButtonStatus {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const stateRef = useRef(INITIAL_VOICE_BUTTON_STATE);
  const [mode, setMode] = useState<VoiceButtonMode>('idle');
  const [modeSince, setModeSince] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [device, setDevice] = useState<{ name: string } | null>(null);
  const [firmware, setFirmware] = useState<string | null>(null);
  const standbyTimerRef = useRef<number | null>(null);

  const dispatchRef = useRef<(event: VoiceButtonEvent) => void>(() => {});
  dispatchRef.current = (event) => {
    if (standbyTimerRef.current !== null && event.type !== 'standby-timeout') {
      window.clearTimeout(standbyTimerRef.current);
      standbyTimerRef.current = null;
    }
    const previous = stateRef.current;
    const { state, effects } = reduceVoiceButton(previous, event);
    stateRef.current = state;
    if (state.mode !== previous.mode) {
      optionsRef.current.onModeChange?.(state.mode);
      setMode(state.mode);
      setModeSince(state.mode === 'idle' ? null : Date.now());
    }
    for (const effect of effects) runEffect(effect);
  };

  const runEffect = (effect: VoiceButtonEffect) => {
    const current = optionsRef.current;
    switch (effect) {
      case 'reveal':
        void window.vibeMeet.voiceButton?.reveal();
        return;
      case 'listen':
        current.setMicMuted(false);
        current.setMicEnabled(true);
        return;
      case 'standby':
        if (!current.micEnabled) return;
        current.setMicMuted(true);
        standbyTimerRef.current = window.setTimeout(() => {
          standbyTimerRef.current = null;
          if (optionsRef.current.micMuted) dispatchRef.current({ type: 'standby-timeout' });
        }, VOICE_BUTTON_STANDBY_RELEASE_MS);
        return;
      case 'release-mic':
        current.setMicEnabled(false);
        return;
      case 'send': {
        setSending(true);
        const work = current.send();
        void work.catch((error: unknown) => console.warn('[voice-button] send failed:', error)).finally(() => {
          setSending(false);
        });
        return;
      }
      case 'interrupt':
        current.interrupt();
        return;
    }
  };

  const recognizer = useMemo<GestureRecognizer>(
    () => createGestureRecognizer({ clock: realClock, emit: (gesture) => dispatchRef.current(gesture) }),
    [],
  );

  // Turning the microphone off from the toolbar ends a call or push-to-talk.
  useEffect(() => {
    if (!options.micEnabled && stateRef.current.mode !== 'idle') dispatchRef.current({ type: 'mic-disabled' });
  }, [options.micEnabled]);

  const hostStateRef = useRef<VoiceButtonHostState>('idle');
  hostStateRef.current = sending ? 'sending' : mode;

  useEffect(() => {
    const hid = navigator.hid;
    if (!hid) return;
    let disposed = false;
    let current: HIDDevice | null = null;
    let heartbeat: number | null = null;

    const onReport = (event: HIDInputReportEvent) => {
      const report = parseVoiceButtonReport(event.data);
      if (!report) return;
      if (report.kind === 'info') {
        setFirmware(report.firmware);
      } else if (report.pressed) {
        recognizer.down();
      } else {
        recognizer.up();
      }
    };
    const beat = (target: HIDDevice) => {
      target.sendReport(0, encodeHeartbeat(hostStateRef.current)).catch(() => {});
    };
    const attach = async (candidate: HIDDevice) => {
      if (current || !isVoiceButtonHid(candidate)) return;
      try {
        if (!candidate.opened) await candidate.open();
      } catch (error) {
        console.warn('[voice-button] could not open the device:', error);
        return;
      }
      if (disposed || current) {
        if (disposed) void candidate.close().catch(() => {});
        return;
      }
      current = candidate;
      candidate.addEventListener('inputreport', onReport);
      setDevice({ name: candidate.productName || 'AhaKey' });
      beat(candidate);
      candidate.sendReport(0, encodeGetInfo()).catch(() => {});
      heartbeat = window.setInterval(() => beat(candidate), VOICE_BUTTON_HEARTBEAT_MS);
    };
    const detach = (target: HIDDevice | null) => {
      if (!target || target !== current) return;
      target.removeEventListener('inputreport', onReport);
      if (heartbeat !== null) window.clearInterval(heartbeat);
      heartbeat = null;
      current = null;
      recognizer.reset();
      setDevice(null);
      setFirmware(null);
    };
    const onConnect = (event: HIDConnectionEvent) => void attach(event.device);
    const onDisconnect = (event: HIDConnectionEvent) => detach(event.device);

    hid.addEventListener('connect', onConnect);
    hid.addEventListener('disconnect', onDisconnect);
    void hid.getDevices().then((devices) => {
      for (const candidate of devices) void attach(candidate);
    }, (error: unknown) => console.warn('[voice-button] device list unavailable:', error));

    return () => {
      disposed = true;
      hid.removeEventListener('connect', onConnect);
      hid.removeEventListener('disconnect', onDisconnect);
      const open = current;
      detach(open);
      void open?.close().catch(() => {});
    };
  }, [recognizer]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    window.__ahaVoiceButton = { down: () => recognizer.down(), up: () => recognizer.up() };
    return () => {
      delete window.__ahaVoiceButton;
    };
  }, [recognizer]);

  useEffect(() => () => {
    if (standbyTimerRef.current !== null) window.clearTimeout(standbyTimerRef.current);
  }, []);

  return {
    connected: device !== null,
    deviceName: device?.name ?? null,
    firmware,
    mode,
    sending,
    modeSince,
  };
}

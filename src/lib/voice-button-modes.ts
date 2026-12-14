/**
 * Behaviour of the hardware voice button, independent of how its edges arrive (WebHID or the dev
 * simulator):
 * - tap: enter call mode (hands-free, every sentence goes out); tap again to end the call
 * - hold: push-to-talk; releasing sends what was said
 * - double tap: interrupt the agent's current reply
 * Capture starts on the press itself, so the first word of a hold is never lost.
 */

export const VOICE_BUTTON_HOLD_MS = 300;
export const VOICE_BUTTON_DOUBLE_TAP_MS = 250;
/** Muted standby keeps the microphone warm for the next press, then releases it. */
export const VOICE_BUTTON_STANDBY_RELEASE_MS = 60_000;

export type VoiceButtonGesture =
  | { type: 'press' }
  | { type: 'hold-start' }
  | { type: 'hold-end'; heldMs: number }
  | { type: 'tap' }
  | { type: 'double-tap' }
  | { type: 'cancel' };

export interface GestureClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface GestureRecognizer {
  down: () => void;
  up: () => void;
  /** Device lost: a hold in progress ends without sending. */
  reset: () => void;
}

export function createGestureRecognizer(options: {
  emit: (gesture: VoiceButtonGesture) => void;
  clock: GestureClock;
  holdMs?: number;
  doubleTapMs?: number;
}): GestureRecognizer {
  const { emit, clock } = options;
  const holdMs = options.holdMs ?? VOICE_BUTTON_HOLD_MS;
  const doubleTapMs = options.doubleTapMs ?? VOICE_BUTTON_DOUBLE_TAP_MS;
  let isDown = false;
  let holding = false;
  let pressedAt = 0;
  let holdTimer: unknown = null;
  let tapTimer: unknown = null;
  // The second press of a double tap is consumed; its release must not start a new tap.
  let swallowRelease = false;

  const clearHold = () => {
    if (holdTimer !== null) clock.clearTimeout(holdTimer);
    holdTimer = null;
  };
  const clearTap = () => {
    if (tapTimer !== null) clock.clearTimeout(tapTimer);
    tapTimer = null;
  };

  return {
    down() {
      if (isDown) return;
      isDown = true;
      if (tapTimer !== null) {
        clearTap();
        swallowRelease = true;
        emit({ type: 'double-tap' });
        return;
      }
      pressedAt = clock.now();
      emit({ type: 'press' });
      holdTimer = clock.setTimeout(() => {
        holdTimer = null;
        holding = true;
        emit({ type: 'hold-start' });
      }, holdMs);
    },
    up() {
      if (!isDown) return;
      isDown = false;
      if (swallowRelease) {
        swallowRelease = false;
        return;
      }
      clearHold();
      if (holding) {
        holding = false;
        emit({ type: 'hold-end', heldMs: clock.now() - pressedAt });
        return;
      }
      tapTimer = clock.setTimeout(() => {
        tapTimer = null;
        emit({ type: 'tap' });
      }, doubleTapMs);
    },
    reset() {
      clearHold();
      clearTap();
      const wasHolding = holding;
      isDown = false;
      holding = false;
      swallowRelease = false;
      if (wasHolding) emit({ type: 'cancel' });
    },
  };
}

export type VoiceButtonMode = 'idle' | 'call' | 'ptt';

export interface VoiceButtonState {
  mode: VoiceButtonMode;
  /** Where a push-to-talk returns when the button is released. */
  pttReturn: 'idle' | 'call';
}

export type VoiceButtonEffect =
  /** Bring the (possibly tray-hidden) window to the front. */
  | 'reveal'
  /** Microphone on and unmuted. */
  | 'listen'
  /** Microphone stays on but muted, ready for the next press. */
  | 'standby'
  /** Microphone off; frees the device. */
  | 'release-mic'
  /** Finish the sentence in flight, then send the composed message. */
  | 'send'
  | 'interrupt';

export type VoiceButtonEvent = VoiceButtonGesture | { type: 'mic-disabled' } | { type: 'standby-timeout' };

export const INITIAL_VOICE_BUTTON_STATE: VoiceButtonState = { mode: 'idle', pttReturn: 'idle' };

export function reduceVoiceButton(
  state: VoiceButtonState,
  event: VoiceButtonEvent,
): { state: VoiceButtonState; effects: VoiceButtonEffect[] } {
  switch (event.type) {
    case 'press':
      return { state, effects: state.mode === 'idle' ? ['reveal', 'listen'] : ['reveal'] };
    case 'hold-start':
      if (state.mode === 'ptt') return { state, effects: [] };
      return { state: { mode: 'ptt', pttReturn: state.mode }, effects: ['listen'] };
    case 'hold-end':
      if (state.mode !== 'ptt') return { state, effects: [] };
      return {
        state: { mode: state.pttReturn, pttReturn: 'idle' },
        effects: state.pttReturn === 'idle' ? ['send', 'standby'] : ['send'],
      };
    case 'cancel':
      if (state.mode !== 'ptt') return { state, effects: [] };
      return {
        state: { mode: state.pttReturn, pttReturn: 'idle' },
        effects: state.pttReturn === 'idle' ? ['standby'] : [],
      };
    case 'tap':
      if (state.mode === 'idle') return { state: { mode: 'call', pttReturn: 'idle' }, effects: ['listen'] };
      if (state.mode === 'call') return { state: { mode: 'idle', pttReturn: 'idle' }, effects: ['standby'] };
      return { state, effects: [] };
    case 'double-tap':
      // The first press of the pair warmed the microphone; idle goes back to standby.
      return { state, effects: state.mode === 'idle' ? ['interrupt', 'standby'] : ['interrupt'] };
    case 'mic-disabled':
      return { state: INITIAL_VOICE_BUTTON_STATE, effects: [] };
    case 'standby-timeout':
      return { state, effects: state.mode === 'idle' ? ['release-mic'] : [] };
  }
}

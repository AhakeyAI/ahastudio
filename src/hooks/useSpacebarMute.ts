import { useEffect, useRef } from 'react';
import { shouldHandleSpacebar } from '../lib/spacebar-mute';

/**
 * While voice input is on, a short space tap toggles mute and a long press talks while muted.
 * With the microphone off the hook installs nothing, so the space key behaves normally everywhere.
 */
export function useSpacebarMute({
  enabled,
  muted,
  setMuted,
}: {
  enabled: boolean;
  muted: boolean;
  setMuted: (muted: boolean | ((prev: boolean) => boolean)) => void;
}) {
  const mutedRef = useRef(muted);
  useEffect(() => { mutedRef.current = muted; }, [muted]);

  useEffect(() => {
    if (!enabled) return;
    let pressTime = 0;
    let wasMuted = false;
    let spaceDown = false;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || !shouldHandleSpacebar(e, true, document.activeElement)) return;
      e.preventDefault();
      spaceDown = true;
      pressTime = Date.now();
      wasMuted = mutedRef.current;
      if (wasMuted) setMuted(false);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if ((e.key !== ' ' && e.code !== 'Space') || !spaceDown) return;
      e.preventDefault();
      spaceDown = false;
      const duration = Date.now() - pressTime;
      if (duration < 300) {
        if (!wasMuted) setMuted(true);
      } else if (wasMuted) {
        setMuted(true);
      }
    };

    const onBlur = () => {
      if (spaceDown && wasMuted) setMuted(true);
      spaceDown = false;
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [enabled, setMuted]);
}

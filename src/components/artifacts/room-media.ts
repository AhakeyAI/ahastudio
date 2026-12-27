// Inline portraits are fixed local artwork. No product or model markup is interpreted.
export function portrait(handle: string) {
  const artwork: Record<string, string> = {
    self: '<circle cx="20" cy="20" r="20" fill="#a7dfce"/><text x="20" y="26" font-size="18" text-anchor="middle" font-weight="600">我</text>',
    main: '<circle cx="20" cy="20" r="20" fill="#ffd6ba"/><path d="M4 34v-13Q2 4 20 4q18 0 16 19v11Z"/><path d="M6 40q4-12 14-12t14 12" fill="#ec855f"/><path d="M8 18q9-2 15-9l9 10q0 13-12 13T8 18" fill="#ffe5d4"/><circle cx="15" cy="21" r="1.5"/><circle cx="25" cy="21" r="1.5"/><path d="M17 26q3 3 6 0" stroke="#242426" stroke-width="1.5" fill="none"/>',
    design:
      '<circle cx="20" cy="20" r="20" fill="#cfc4f6"/><rect x="7" y="11" width="26" height="20" rx="9"/><path d="M4 19v5m32-5v5" stroke="#292731" stroke-width="3" stroke-linecap="round"/><path d="M15.5 19v4m9-4v4" stroke="#dbcfff" stroke-width="3.6" stroke-linecap="round"/>',
    dev: '<circle cx="20" cy="20" r="20" fill="#ffdf7e"/><path d="M6 25 16 8Q20 2 24 8l10 17q4 7-4 7H10q-8 0-4-7"/><path d="M16 20v4m8-4v4" stroke="#ffdf7e" stroke-width="3.3" stroke-linecap="round"/><path d="M30 10h6m-3-3v6" stroke="#26252a" stroke-width="1.8"/>',
  };
  const span = document.createElement('span');
  span.className = 'portrait';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML =
    '<svg viewBox="0 0 40 40" fill="#26252a">' +
    (artwork[handle] ||
      artwork.design.replace(
        '#cfc4f6',
        ['#bcebd9', '#abd9ff', '#ffc9cf'][Number(handle.split('-')[1]) - 1] || '#bcebd9',
      )) +
    '</svg>';
  return span;
}
export function audioEnvelope(wave: HTMLCanvasElement) {
  let frame = 0;
  // Store a short rolling envelope of the actual microphone signal.
  const levels = new Float32Array(72);
  let advance = 0,
    lastSample = 0,
    peak = 0;
  function draw(time: number) {
    const ctx = wave.getContext('2d')!;
    const width = wave.clientWidth,
      height = wave.clientHeight,
      dpr = devicePixelRatio;
    if (wave.width !== Math.round(width * dpr) || wave.height !== Math.round(height * dpr)) {
      wave.width = Math.round(width * dpr);
      wave.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    // Interpolate between the worklet's 40 ms audio frames.
    if (time - advance >= 40) {
      levels.copyWithin(0, 1);
      levels[levels.length - 1] = time - lastSample < 120 ? peak : 0;
      peak = 0;
      advance = time - advance >= 80 ? time : advance + 40;
    }
    const step = width / (levels.length - 1);
    const gradient = ctx.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, '#43aa87');
    gradient.addColorStop(0.53, '#0c987f');
    gradient.addColorStop(1, '#17a4b1');
    ctx.strokeStyle = gradient;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    for (let i = 0; i < levels.length; i++) {
      const x = (i + 1 - (time - advance) / 40) * step;
      const amplitude = Math.sqrt(levels[i]);
      const half = ((height - 4) * amplitude) / 2 + 0.05;
      ctx.globalAlpha = Math.max(0, Math.min(1, x / 16, (width - x) / 16)) * (0.4 + 0.6 * amplitude);
      ctx.beginPath();
      ctx.moveTo(x, height / 2 - half);
      ctx.lineTo(x, height / 2 + half);
      ctx.stroke();
    }
    frame = requestAnimationFrame(draw);
  }

  return {
    levels,
    sample(value: number) {
      peak = Math.max(peak, Math.min(1, value));
      lastSample = performance.now();
    },
    show(visible: boolean) {
      if (visible && !frame) frame = requestAnimationFrame(draw);
      if (!visible && frame) {
        cancelAnimationFrame(frame);
        frame = advance = peak = 0;
        levels.fill(0);
      }
    },
  };
}

export function deviceFailure(name: string) {
  if (['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(name)) return 'denied';
  if (['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(name)) return 'missing';
  if (['NotReadableError', 'TrackStartError'].includes(name)) return 'busy';
  return 'init';
}

export function recorder(send: (op: string, value?: unknown) => void) {
  let stream: MediaStream | undefined,
    ctx: AudioContext | undefined,
    node: AudioWorkletNode | undefined,
    current: string | undefined;
  function stop() {
    current = undefined;
    if (node) {
      node.onprocessorerror = node.port.onmessage = node.port.onmessageerror = null;
      node.port.close();
      node.disconnect();
      node = undefined;
    }
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    stream = undefined;
    void ctx?.close().catch(() => {});
    ctx = undefined;
  }
  async function record(captureId: string) {
    stop();
    current = captureId;
    const fail = (code: string) => {
      if (current !== captureId) return;
      stop();
      send('micError', { captureId, code });
    };
    let stage = 'device';
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (current !== captureId) {
        mic.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = mic;
      stage = 'init';
      const tracks = mic.getAudioTracks();
      if (!tracks.length) return fail('missing');
      for (const track of tracks) {
        track.onended = () => fail('capture');
        if (track.readyState === 'ended') return fail('capture');
      }
      ctx = new AudioContext({ sampleRate: 16000 });
      stage = 'module';
      await ctx.audioWorklet.addModule(new URL('./room-pcm.js?no-inline', import.meta.url));
      if (current !== captureId) return;
      stage = 'init';
      node = new AudioWorkletNode(ctx, 'room-pcm');
      node.onprocessorerror = node.port.onmessageerror = () => fail('capture');
      node.port.onmessage = (e) => {
        if (current !== captureId) return;
        if (e.data === 'end') {
          stop();
          send('finish', { captureId });
        } else send('pcm', { captureId, bytes: new Uint8Array(e.data) });
      };
      ctx.createMediaStreamSource(mic).connect(node);
      node.connect(ctx.destination);
    } catch (error) {
      if (stage === 'module') return fail('module');
      if (stage === 'device') return fail(deviceFailure((error as { name?: string })?.name ?? ''));
      fail('init');
    }
  }
  function end(captureId: string) {
    if (current !== captureId) return;
    if (node) node.port.postMessage('end');
    else {
      stop();
      send('cancel', { captureId });
    }
  }
  return { stop, record, end };
}

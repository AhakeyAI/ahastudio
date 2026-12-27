(() => {
  const { send, listen } = window.floatUI;
  function deviceFailure(name) {
    if (['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(name)) return 'denied';
    if (['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(name)) return 'missing';
    if (['NotReadableError', 'TrackStartError'].includes(name)) return 'busy';
    return 'init';
  }

  let stream,
    ctx,
    node,
    current;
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
  async function record(captureId) {
    stop();
    current = captureId;
    const fail = (code) => {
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
      await ctx.audioWorklet.addModule('microphone.js');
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
      if (stage === 'device') return fail(deviceFailure(error?.name ?? ''));
      fail('init');
    }
  }
  function end(captureId) {
    if (current !== captureId) return;
    if (node) node.port.postMessage('end');
    else {
      stop();
      send('cancel', { captureId });
    }
  }
  listen((s) => {
    if (s.audio === 'start') void record(s.captureId);
    if (s.audio === 'end') end(s.captureId);
    if (s.audio === 'stop') stop();
  });
  addEventListener('pagehide', stop);
})();

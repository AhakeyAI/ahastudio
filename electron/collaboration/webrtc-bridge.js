'use strict';

const SCTP_LIMIT = 16 * 1024;
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const STREAM_HEADER = 40;
const CONTROL_HEADER = 4;
const STREAM_PACKET_LIMIT = STREAM_HEADER + 32 * 1024;
const CONTROL_LIMIT = 512 * 1024;
const SIGNAL_LIMIT = 24 * 1024;
const CANDIDATE_LIMIT = 128;
const encoder = new TextEncoder();

// SCTP preserves message order. A packet can span messages when the packet is larger than maxMessageSize.
function packetReader(header, max, readSize, receive) {
  let packet;
  let offset = 0;
  return chunk => {
    if (!(chunk instanceof ArrayBuffer) || !chunk.byteLength || chunk.byteLength > SCTP_LIMIT) throw new Error('Invalid SCTP chunk');
    if (!packet) {
      if (chunk.byteLength < header) throw new Error('Invalid packet header');
      const length = header + readSize(new DataView(chunk));
      if (length > max || chunk.byteLength > length) throw new Error('Invalid packet size');
      if (chunk.byteLength === length) { receive(chunk); return; }
      packet = new Uint8Array(length);
    }
    if (offset + chunk.byteLength > packet.length) throw new Error('Invalid packet fragment');
    packet.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
    if (offset === packet.length) {
      const buffer = packet.buffer;
      packet = undefined;
      offset = 0;
      receive(buffer);
    }
  };
}

async function sendPacket(channel, packet, size, lifetime) {
  for (let offset = 0; offset < packet.byteLength; offset += size) {
    lifetime.throwIfAborted();
    if (channel.bufferedAmount > HIGH_WATER) {
      await new Promise((resolve, reject) => {
        const done = error => {
          clearTimeout(timeout);
          channel.removeEventListener('bufferedamountlow', drain);
          lifetime.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        };
        const drain = () => done();
        const abort = () => done(lifetime.reason);
        const timeout = setTimeout(() => done(new Error('SCTP send stalled')), 5_000);
        channel.addEventListener('bufferedamountlow', drain, { once: true });
        lifetime.addEventListener('abort', abort, { once: true });
      });
    }
    lifetime.throwIfAborted();
    channel.send(packet.subarray(offset, offset + size));
  }
}

function candidateType(type, address) {
  if (!['host', 'srflx', 'prflx', 'relay'].includes(type)) return;
  if (typeof address === 'string' && address.includes(':')) return type + '/ipv6';
  if (typeof address === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return type + '/ipv4';
  return type;
}

async function selectedIce(pc) {
  const stats = await pc.getStats();
  const reports = [...stats.values()];
  const selected = reports.find(report => report.type === 'transport' && report.selectedCandidatePairId);
  const pair = selected ? stats.get(selected.selectedCandidatePairId) :
    reports.find(report => report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated);
  if (pair?.state !== 'succeeded') return;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  const localType = candidateType(local?.candidateType, local?.address);
  const remoteType = candidateType(remote?.candidateType, remote?.address);
  if (!localType || !remoteType) return;
  const path = local.candidateType === 'host' && remote.candidateType === 'host' ? 'lan-direct' :
    [local.candidateType, remote.candidateType].some(type => type === 'srflx' || type === 'prflx') ? 'p2p-direct' : undefined;
  return { path, pair: { local: localType, remote: remoteType } };
}

function openPeer(port, { initiator, sessionId, iceServers }) {
  const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const channels = {};
  const sending = { stream: Promise.resolve(), control: Promise.resolve() };
  const pendingCandidates = [];
  let candidateCount = 0;
  let candidateTimer;
  const remoteCandidates = new Map();
  const appliedCandidates = new Set();
  const localTypes = new Set();
  const remoteTypes = new Set();
  let remoteSession = initiator ? sessionId : undefined;
  let responderSession;
  let path;
  let negotiating = Promise.resolve();
  let disconnected;
  let pathTimer;
  let heartbeat;
  let lastPong;
  let selectedPair;
  let lastDiagnostic;

  function diagnose(stage, error) {
    const event = { type: 'diag', stage, iceState: pc.iceConnectionState,
      localTypes: [...localTypes].sort(), remoteTypes: [...remoteTypes].sort(), selectedPair, error };
    const key = JSON.stringify(event);
    if (lastDiagnostic === key) return;
    lastDiagnostic = key;
    port.postMessage(event);
  }

  function finish(error) {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(disconnected);
    clearTimeout(pathTimer);
    clearTimeout(candidateTimer);
    clearInterval(heartbeat);
    clearInterval(retrySignal);
    diagnose('closed', typeof error === 'string' ? error : undefined);
    pc.close();
    port.postMessage({ type: 'closed' });
    port.close();
  }

  function emitSignal(message, id = remoteSession) {
    if (!signal.aborted && id) port.postMessage({ type: 'signal', sessionId: id, signal: message });
  }

  function repeatDescription() {
    if (signal.aborted) return;
    const description = pc.localDescription?.toJSON();
    if (!description) return;
    emitSignal(initiator ? { t: 'offer', description } : { t: 'answer', description, epoch: sessionId });
  }

  function flushCandidates() {
    clearTimeout(candidateTimer);
    candidateTimer = undefined;
    if (!remoteSession || !pc.localDescription || signal.aborted) return;
    let candidates = [];
    let size = encoder.encode('{"t":"ice-batch","candidates":[]}').length;
    const overhead = size;
    for (const { value, bytes } of pendingCandidates.splice(0)) {
      if (size + bytes + 1 > SIGNAL_LIMIT) {
        emitSignal({ t: 'ice-batch', candidates });
        candidates = [];
        size = overhead;
      }
      size += bytes + (candidates.length > 0 ? 1 : 0);
      candidates.push(value);
    }
    if (candidates.length) emitSignal({ t: 'ice-batch', candidates });
  }

  const retrySignal = setInterval(() => {
    if (initiator && !pc.remoteDescription) repeatDescription();
    if (!initiator && !remoteSession) emitSignal({ t: 'ready' }, sessionId);
  }, 3_500);

  pc.onicecandidate = ({ candidate }) => {
    if (signal.aborted || !candidate || candidateCount >= CANDIDATE_LIMIT) return;
    const value = candidate.toJSON();
    const bytes = encoder.encode(JSON.stringify(value)).length;
    if (bytes > 2 * 1024) return;
    const type = candidateType(candidate.type, candidate.address);
    if (type) {
      localTypes.add(type);
      diagnose('gathering');
    }
    candidateCount++;
    pendingCandidates.push({ value, bytes });
    candidateTimer ??= setTimeout(flushCandidates, 120);
  };

  async function addCandidate(candidate) {
    const key = JSON.stringify(candidate);
    if (appliedCandidates.size >= CANDIDATE_LIMIT || appliedCandidates.has(key)) return;
    appliedCandidates.add(key);
    try {
      await pc.addIceCandidate(candidate);
      if (signal.aborted || typeof RTCIceCandidate !== 'function') return;
      const accepted = new RTCIceCandidate(candidate);
      const type = candidateType(accepted.type, accepted.address);
      if (type) {
        remoteTypes.add(type);
        diagnose('ice');
      }
    } catch { if (!signal.aborted) diagnose('ice', 'ICE_CANDIDATE_REJECTED'); }
  }

  async function handleSignal(id, message) {
    if (signal.aborted || !message || typeof message !== 'object') return;
    if (message.t === 'ready' && initiator) {
      if (pc.remoteDescription && responderSession && responderSession !== id) { finish(); return; }
      responderSession = id;
      if (!pc.remoteDescription) repeatDescription();
      return;
    }
    if (message.t === 'offer' && !initiator && remoteSession && remoteSession !== id) {
      finish();
      return;
    }
    if (remoteSession && remoteSession !== id) return;
    if (message.t === 'ice' || message.t === 'ice-batch') {
      const incoming = message.t === 'ice' ? [message.candidate] : message.candidates;
      if (!Array.isArray(incoming) || incoming.length > CANDIDATE_LIMIT) return;
      for (const candidate of incoming) {
        if (typeof candidate?.candidate !== 'string') continue;
        if (pc.remoteDescription) await addCandidate(candidate);
        else {
          if (!remoteCandidates.has(id) && remoteCandidates.size < 4) remoteCandidates.set(id, new Map());
          const candidates = remoteCandidates.get(id);
          if (candidates && candidates.size < CANDIDATE_LIMIT) candidates.set(JSON.stringify(candidate), candidate);
        }
      }
      return;
    }
    const expected = initiator ? 'answer' : 'offer';
    if (message.t !== expected || message.description?.type !== expected || typeof message.description.sdp !== 'string') return;
    if (pc.remoteDescription) {
      if (!initiator) repeatDescription();
      return;
    }
    if (initiator) {
      if (typeof message.epoch !== 'string' || (responderSession && message.epoch !== responderSession)) return;
      responderSession = message.epoch;
    }
    remoteSession = id;
    await pc.setRemoteDescription(message.description);
    for (const candidate of remoteCandidates.get(id)?.values() ?? []) await addCandidate(candidate);
    remoteCandidates.clear();
    if (!initiator) {
      await pc.setLocalDescription(await pc.createAnswer());
      repeatDescription();
      flushCandidates();
    }
    clearInterval(retrySignal);
  }

  async function checkPath() {
    clearTimeout(pathTimer);
    if (signal.aborted || channels.control?.readyState !== 'open' || channels.stream?.readyState !== 'open') return;
    const selected = await selectedIce(pc);
    if (signal.aborted) return;
    if (selected) {
      selectedPair = selected.pair;
      localTypes.add(selectedPair.local);
      remoteTypes.add(selectedPair.remote);
      diagnose('selected');
    }
    if (selected?.path && selected.path !== path) {
      path = selected.path;
      port.postMessage({ type: 'path', path });
    } else if (!path) pathTimer = setTimeout(() => void checkPath().catch(finish), 100);
  }

  function opened() {
    if (!heartbeat && channels.control?.readyState === 'open' && channels.stream?.readyState === 'open') {
      lastPong = performance.now();
      heartbeat = setInterval(() => {
        if (performance.now() - lastPong > 35_000) { finish('HEARTBEAT_TIMEOUT'); return; }
        try { channels.control.send('ping'); } catch { finish(); return; }
        void checkPath().catch(finish);
      }, 15_000);
    }
    void checkPath().catch(finish);
  }

  function addChannel(channel) {
    const name = channel.label === 'aha-control' ? 'control' : channel.label === 'aha-stream' ? 'stream' : undefined;
    if (!name || channels[name] || !channel.ordered || channel.maxPacketLifeTime !== null || channel.maxRetransmits !== null) {
      channel.close();
      finish();
      return;
    }
    channels[name] = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = opened;
    channel.onclose = channel.onerror = finish;
    // MessagePortMain cannot deserialize a transferred ArrayBuffer. Use a binary structured clone.
    const deliver = (buffer, offset = 0) =>
      port.postMessage({ type: name, payload: new Uint8Array(buffer, offset) });
    const receive = name === 'stream'
      ? packetReader(STREAM_HEADER, STREAM_PACKET_LIMIT, view => view.getUint32(36), deliver)
      : packetReader(CONTROL_HEADER, CONTROL_HEADER + CONTROL_LIMIT, view => view.getUint32(0),
        buffer => deliver(buffer, CONTROL_HEADER));
    channel.onmessage = ({ data }) => {
      try {
        if (name === 'control' && data === 'ping') channel.send('pong');
        else if (name === 'control' && data === 'pong') lastPong = performance.now();
        else receive(data);
      } catch { finish(); }
    };
    if (channel.readyState === 'open') opened();
  }

  pc.onicegatheringstatechange = () => { if (!signal.aborted) diagnose('gathering'); };
  pc.oniceconnectionstatechange = () => {
    if (signal.aborted) return;
    diagnose('ice');
    clearTimeout(disconnected);
    if (['failed', 'closed'].includes(pc.iceConnectionState)) finish('ICE_FAILED');
    else if (pc.iceConnectionState === 'disconnected') disconnected = setTimeout(() => finish('ICE_DISCONNECTED'), 2_000);
    else void checkPath().catch(finish);
  };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') finish('CONNECTION_FAILED'); };
  pc.ondatachannel = ({ channel }) => addChannel(channel);
  port.onclose = finish;
  port.onmessage = ({ data }) => {
    if (data.type === 'signal') {
      negotiating = negotiating.then(() => handleSignal(data.sessionId, data.signal)).catch(() => finish('SIGNAL_NEGOTIATION_FAILED'));
      return;
    }
    const { type, id, packets } = data;
    if (type !== 'stream' && type !== 'control') return;
    sending[type] = sending[type].then(async () => {
      const size = Math.min(SCTP_LIMIT, pc.sctp?.maxMessageSize || SCTP_LIMIT);
      const channel = channels[type];
      if (channel?.readyState !== 'open' || size < STREAM_HEADER) throw new Error('SCTP unavailable');
      for (const packet of packets) await sendPacket(channel, packet, size, signal);
      port.postMessage({ type: 'sent', id });
    }).catch(() => finish('SCTP_FAILED'));
  };
  if (initiator) {
    addChannel(pc.createDataChannel('aha-control', { ordered: true }));
    addChannel(pc.createDataChannel('aha-stream', { ordered: true }));
    negotiating = (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      repeatDescription();
      flushCandidates();
    })().catch(() => finish('SIGNAL_NEGOTIATION_FAILED'));
  } else emitSignal({ t: 'ready' }, sessionId);
}

window.addEventListener('message', event => {
  if (event.source !== window || event.data?.type !== 'webrtc:open-peer' || event.ports.length !== 1) return;
  const port = event.ports[0];
  try { openPeer(port, event.data.options); }
  catch { port.postMessage({ type: 'closed' }); port.close(); }
});

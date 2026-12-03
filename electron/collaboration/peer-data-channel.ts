import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const FRAME_HEADER = 40;
export const FRAGMENT_LIMIT = 32 * 1024;
export const FRAME_LIMIT = 512 * 1024;
export const FLOW_WINDOW = 1024 * 1024;
export const FLAG_ENCRYPTED = 1;
const DEFLATE = 6;
export const streamIdPattern = /^[0-9a-f]{32}$/;

export const FrameType = {
  SNAPSHOT: 1, OUTPUT: 2, RESIZE: 3, INPUT: 4, ARTIFACT_CHUNK: 5, ACK_FLOW: 6, HANDOFF_CUTOVER: 7,
} as const;

export type TransportPathKind = 'hub-ws-relay' | 'lan-direct' | 'p2p-direct';
export interface PeerDataFrame {
  streamId: string;
  frameType: number;
  sequence: bigint;
  payload: Uint8Array;
}
export interface PeerDataChannel {
  readonly streamId: string;
  readonly activePath: TransportPathKind;
  send(frame: PeerDataFrame): Promise<void>;
  onFrame(listener: (frame: PeerDataFrame) => void): () => void;
  onPathChange(listener: (path: TransportPathKind) => void): () => void;
  onAvailability(listener: (ready: boolean) => void): () => void;
  close(): Promise<void>;
}

export interface DirectTransportProvider {
  readonly id: string;
  readonly pathKind: Exclude<TransportPathKind, 'hub-ws-relay'>;
  isSupported(): boolean;
  connect(params: {
    streamId: string;
    peerDeviceId: string;
    role: 'initiator' | 'responder';
    sendSignal: (signal: Uint8Array) => Promise<void>;
    onSignal: (listener: (signal: Uint8Array) => void) => () => void;
    signal: AbortSignal;
  }): Promise<PeerDataChannel | null>;
}

export class StreamProtocolError extends Error {
  constructor(readonly code = 'STREAM_PROTOCOL_ERROR') { super(code); }
}

export function encodeFrame(frame: PeerDataFrame): Buffer[] {
  if (!streamIdPattern.test(frame.streamId) || frame.payload.byteLength > FRAME_LIMIT ||
      frame.frameType < 1 || frame.frameType > 7 || frame.sequence < 1n || frame.sequence > 0xffffffffffffffffn) {
    throw new StreamProtocolError();
  }
  let payload = Buffer.from(frame.payload);
  let flags = 0;
  if (payload.length > 128 && frame.frameType !== FrameType.ACK_FLOW && frame.frameType !== FrameType.HANDOFF_CUTOVER) {
    const compressed = deflateRawSync(payload);
    if (compressed.length < payload.length) { payload = compressed; flags = DEFLATE; }
  }
  const count = Math.max(1, Math.ceil(payload.length / FRAGMENT_LIMIT));
  return Array.from({ length: count }, (_, index) => {
    const chunk = payload.subarray(index * FRAGMENT_LIMIT, (index + 1) * FRAGMENT_LIMIT);
    const packet = Buffer.alloc(FRAME_HEADER + chunk.length);
    packet.writeUInt16BE(0x4148);
    packet[2] = 1;
    packet[3] = frame.frameType;
    packet[4] = flags;
    Buffer.from(frame.streamId, 'hex').copy(packet, 8);
    packet.writeBigUInt64BE(frame.sequence, 24);
    packet.writeUInt16BE(index, 32);
    packet.writeUInt16BE(count, 34);
    packet.writeUInt32BE(chunk.length, 36);
    chunk.copy(packet, FRAME_HEADER);
    return packet;
  });
}

/** One ordered fragment assembler per stream and transport. */
export class FrameDecoder {
  private pending?: { frame: PeerDataFrame; flags: number; count: number; chunks: Buffer[]; size: number };

  accept(packet: Buffer): PeerDataFrame | undefined {
    try { return this.decode(packet); }
    catch (error) {
      this.pending = undefined;
      if (error instanceof StreamProtocolError) throw error;
      throw new StreamProtocolError();
    }
  }

  private decode(packet: Buffer): PeerDataFrame | undefined {
    if (packet.length < FRAME_HEADER || packet.readUInt16BE() !== 0x4148 || packet[2] !== 1) {
      throw new StreamProtocolError();
    }
    const flags = packet[4]!;
    if (flags & FLAG_ENCRYPTED) throw new StreamProtocolError('STREAM_ENCRYPTION_UNSUPPORTED');
    const frameType = packet[3]!;
    const sequence = packet.readBigUInt64BE(24);
    const index = packet.readUInt16BE(32);
    const count = packet.readUInt16BE(34);
    const size = packet.readUInt32BE(36);
    const streamId = packet.toString('hex', 8, 24);
    if (packet[5] || packet.readUInt16BE(6) || (flags !== 0 && flags !== DEFLATE) ||
        frameType < 1 || frameType > 7 || sequence === 0n || count < 1 || count > FRAME_LIMIT / FRAGMENT_LIMIT ||
        index >= count || size > FRAGMENT_LIMIT || size !== packet.length - FRAME_HEADER ||
        (index < count - 1 && size !== FRAGMENT_LIMIT) || (count > 1 && !size)) {
      throw new StreamProtocolError();
    }
    if (index === 0) {
      if (this.pending) throw new StreamProtocolError();
      this.pending = { frame: { streamId, frameType, sequence, payload: Buffer.alloc(0) }, flags, count, chunks: [], size: 0 };
    }
    const pending = this.pending;
    if (!pending || pending.frame.streamId !== streamId || pending.frame.frameType !== frameType ||
        pending.frame.sequence !== sequence || pending.flags !== flags || pending.count !== count ||
        pending.chunks.length !== index || pending.size + size > FRAME_LIMIT) throw new StreamProtocolError();
    pending.chunks.push(packet.subarray(FRAME_HEADER));
    pending.size += size;
    if (index + 1 !== count) return;
    this.pending = undefined;
    const body = Buffer.concat(pending.chunks, pending.size);
    return { ...pending.frame, payload: flags ? inflateRawSync(body, { maxOutputLength: FRAME_LIMIT }) : body };
  }
}

export function flowPayload(acked: bigint, window = FLOW_WINDOW): Buffer {
  const body = Buffer.alloc(12);
  body.writeBigUInt64BE(acked);
  body.writeUInt32BE(window, 8);
  return body;
}

export function readFlow(payload: Uint8Array): { acked: bigint; window: number } {
  if (payload.byteLength !== 12) throw new StreamProtocolError();
  const body = Buffer.from(payload);
  const window = body.readUInt32BE(8);
  if (window > FLOW_WINDOW) throw new StreamProtocolError();
  return { acked: body.readBigUInt64BE(), window };
}

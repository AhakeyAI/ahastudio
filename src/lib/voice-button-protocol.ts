/**
 * Wire format of the AhaKey hardware voice button's vendor HID collection. The full contract the
 * firmware implements (descriptors, timing, keyboard fallback) is `docs/hardware-voice-button.md`;
 * the IDs must match `electron/voice-button.ts`.
 */

export const VOICE_BUTTON_VENDOR_ID = 0x1a86;
export const VOICE_BUTTON_PRODUCT_ID = 0xfe5a;
export const VOICE_BUTTON_USAGE_PAGE = 0xff31;
export const VOICE_BUTTON_USAGE = 0x01;
export const VOICE_BUTTON_REPORT_BYTES = 8;
/** The firmware falls back to its keyboard shortcut once heartbeats stop for this long. */
export const VOICE_BUTTON_HEARTBEAT_MS = 1000;
export const VOICE_BUTTON_FALLBACK_TIMEOUT_S = 3;

const REPORT_BUTTON = 0x01;
const REPORT_INFO = 0x02;
const CMD_HEARTBEAT = 0x10;
const CMD_GET_INFO = 0x30;

export type VoiceButtonHostState = 'idle' | 'call' | 'ptt' | 'sending';
const HOST_STATE_CODE: Record<VoiceButtonHostState, number> = { idle: 0, call: 1, ptt: 2, sending: 3 };

export type VoiceButtonReport =
  | { kind: 'button'; pressed: boolean; seq: number; heldMs: number; uptimeMs: number; fallbackFired: boolean }
  | { kind: 'info'; firmware: string; mode: number };

export interface VoiceButtonCollectionLike {
  usagePage?: number;
  usage?: number;
}

export function isVoiceButtonCollection(collection: VoiceButtonCollectionLike): boolean {
  return collection.usagePage === VOICE_BUTTON_USAGE_PAGE && collection.usage === VOICE_BUTTON_USAGE;
}

export function isVoiceButtonHid(device: { vendorId: number; productId: number; collections?: readonly VoiceButtonCollectionLike[] }): boolean {
  return device.vendorId === VOICE_BUTTON_VENDOR_ID &&
    device.productId === VOICE_BUTTON_PRODUCT_ID &&
    (device.collections ?? []).some(isVoiceButtonCollection);
}

/** Decodes one 8-byte input report; anything malformed or unknown is ignored (null). */
export function parseVoiceButtonReport(data: DataView): VoiceButtonReport | null {
  if (data.byteLength < VOICE_BUTTON_REPORT_BYTES) return null;
  const type = data.getUint8(0);
  if (type === REPORT_BUTTON) {
    const edge = data.getUint8(1);
    if (edge !== 1 && edge !== 2) return null;
    return {
      kind: 'button',
      pressed: edge === 1,
      seq: data.getUint8(2),
      heldMs: data.getUint16(3, true),
      uptimeMs: data.getUint16(5, true),
      fallbackFired: (data.getUint8(7) & 0x01) !== 0,
    };
  }
  if (type === REPORT_INFO) {
    return {
      kind: 'info',
      firmware: `${data.getUint8(1)}.${data.getUint8(2)}.${data.getUint8(3)}`,
      mode: data.getUint8(4),
    };
  }
  return null;
}

export function encodeHeartbeat(state: VoiceButtonHostState): Uint8Array<ArrayBuffer> {
  const report = new Uint8Array(VOICE_BUTTON_REPORT_BYTES);
  report[0] = CMD_HEARTBEAT;
  report[1] = HOST_STATE_CODE[state];
  report[2] = VOICE_BUTTON_FALLBACK_TIMEOUT_S;
  return report;
}

export function encodeGetInfo(): Uint8Array<ArrayBuffer> {
  const report = new Uint8Array(VOICE_BUTTON_REPORT_BYTES);
  report[0] = CMD_GET_INFO;
  return report;
}

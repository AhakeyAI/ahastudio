import { BrowserWindow, MessageChannelMain } from 'electron';
import { fileURLToPath } from 'node:url';
import { FLOW_WINDOW, type TransportPathKind } from './peer-data-channel.js';
import type { IceServers } from './protocol.js';
import type { BRIDGE_ERRORS, BRIDGE_STAGES, CandidateType, SelectedPair } from './webrtc-diagnostics.js';

export type DirectPath = Exclude<TransportPathKind, 'hub-ws-relay'>;
export interface BridgeOptions {
  initiator: boolean;
  sessionId: string;
  iceServers: IceServers;
}

export type BridgeEvent =
  | { type: 'signal'; sessionId: string; signal: unknown }
  | { type: 'path'; path: DirectPath }
  | { type: 'diag'; stage: typeof BRIDGE_STAGES[number]; iceState: RTCIceConnectionState;
      localTypes: CandidateType[]; remoteTypes: CandidateType[]; selectedPair?: SelectedPair;
      error?: typeof BRIDGE_ERRORS[number] }
  | { type: 'stream' | 'control'; payload: Uint8Array }
  | { type: 'closed' };

export interface BridgePeer {
  signal(sessionId: string, signal: unknown): void;
  send(channel: 'stream' | 'control', packets: Uint8Array[]): Promise<void>;
  close(): void;
}

export interface PeerBridge {
  setActive(active: boolean): void;
  open(options: BridgeOptions, receive: (event: BridgeEvent) => void): BridgePeer;
  close(): void;
}

const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));

export class WebRtcBridgeHost implements PeerBridge {
  private window?: BrowserWindow;
  private loaded?: Promise<void>;
  private idle?: ReturnType<typeof setTimeout>;
  private readonly windows = new WeakSet<BrowserWindow>();
  private readonly links = new Set<BridgePeer>();

  owns(window: BrowserWindow) { return this.windows.has(window); }

  setActive(active: boolean) {
    if (active) {
      clearTimeout(this.idle);
      this.idle = undefined;
    } else if (this.window && !this.idle) {
      this.idle = setTimeout(() => this.close(), 60_000);
      this.idle.unref();
    }
  }

  open(options: BridgeOptions, receive: (event: BridgeEvent) => void): BridgePeer {
    const window = this.window ?? this.createWindow();
    const { port1, port2 } = new MessageChannelMain();
    let transferred = false;
    let closed = false;
    let nextId = 0;
    let bytes = 0;
    const pending = new Map<number, { bytes: number; resolve(): void; reject(error: Error): void }>();
    const disconnected = new Error('WebRTC link disconnected');
    const post = (message: unknown) => {
      if (closed) throw disconnected;
      port1.postMessage(message);
    };
    const link: BridgePeer = {
      signal: (sessionId, signal) => post({ type: 'signal', sessionId, signal }),
      send: async (channel, packets) => {
        const size = packets.reduce((sum, packet) => sum + packet.byteLength, 0);
        if (size + bytes > 2 * FLOW_WINDOW || pending.size >= 128) throw new Error('WebRTC send queue is full');
        const id = ++nextId;
        return new Promise((resolve, reject) => {
          post({ type: channel, id, packets });
          bytes += size;
          pending.set(id, { bytes: size, resolve, reject });
        });
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.links.delete(link);
        port1.close();
        if (!transferred) port2.close();
        for (const request of pending.values()) request.reject(disconnected);
        pending.clear();
        receive({ type: 'closed' });
      },
    };
    this.links.add(link);
    port1.on('close', link.close);
    port1.on('message', ({ data }: { data: BridgeEvent | { type: 'sent'; id: number } }) => {
      if (closed) return;
      if (!data || data.type === 'closed') link.close();
      else if (data.type === 'sent') {
        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        bytes -= request.bytes;
        request.resolve();
      } else receive(data);
    });
    port1.start();
    void this.loaded!.then(() => {
      if (closed || window !== this.window) return;
      window.webContents.postMessage('webrtc:open-peer', options, [port2]);
      transferred = true;
    }).catch(link.close);
    return link;
  }

  private createWindow() {
    const window = this.window = new BrowserWindow({
      show: false, width: 1, height: 1, skipTaskbar: true,
      webPreferences: {
        contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
        partition: 'aha-webrtc-bridge', preload: asset('webrtc-bridge-preload.cjs'),
      },
    });
    this.windows.add(window);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    const gone = () => { if (this.window === window) this.close(); };
    window.webContents.once('render-process-gone', gone);
    window.once('closed', gone);
    this.loaded = window.loadFile(asset('webrtc-bridge.html'));
    void this.loaded.catch(gone);
    return window;
  }

  close() {
    clearTimeout(this.idle);
    this.idle = undefined;
    const window = this.window;
    this.window = undefined;
    this.loaded = undefined;
    for (const link of this.links) link.close();
    if (window && !window.isDestroyed()) window.destroy();
  }
}

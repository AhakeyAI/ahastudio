import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const LIMIT = 512 * 1024;
const MAX_PENDING = 128;

export const ICE_STATES = ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed'] as const;
export const BRIDGE_STAGES = ['gathering', 'signaling', 'ice', 'selected', 'closed'] as const;
export const BRIDGE_ERRORS = ['ICE_CANDIDATE_REJECTED', 'ICE_FAILED', 'ICE_DISCONNECTED', 'CONNECTION_FAILED',
  'SIGNAL_NEGOTIATION_FAILED', 'SCTP_FAILED', 'HEARTBEAT_TIMEOUT'] as const;
export type CandidateType = `${'host' | 'srflx' | 'prflx' | 'relay'}${'' | '/ipv4' | '/ipv6'}`;
export type SelectedPair = { local: CandidateType; remote: CandidateType };
const isCandidateType = (value: unknown): value is CandidateType =>
  typeof value === 'string' && value.trim() === value && /^(host|srflx|prflx|relay)(\/ipv[46])?$/.test(value);

export function candidateTypes(values: unknown): CandidateType[] {
  return Array.isArray(values) ? [...new Set(values.slice(0, 12).filter(isCandidateType))].sort() : [];
}

export function candidatePair(value?: SelectedPair): SelectedPair | undefined {
  if (isCandidateType(value?.local) && isCandidateType(value?.remote)) return { local: value.local, remote: value.remote };
}

export class WebRtcDiagnosticsLog {
  private readonly pending: string[] = [];
  private draining?: Promise<void>;

  constructor(private readonly file: string) {}

  append(record: object) {
    if (this.pending.length === MAX_PENDING) this.pending.shift();
    this.pending.push(JSON.stringify(record) + '\n');
    this.draining ??= this.drain();
  }

  flush() { return this.draining; }

  private async drain() {
    try {
      while (this.pending.length) {
        const batch = this.pending.splice(0).join('');
        try {
          await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
          const size = await stat(this.file).then(info => info.size, error => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
            throw error;
          });
          if (size + Buffer.byteLength(batch) <= LIMIT) await appendFile(this.file, batch, { mode: 0o600 });
          else await writeFile(this.file, batch, { mode: 0o600 });
        } catch {
          // Diagnostics must never block collaboration or expose local paths in errors.
          console.warn('[collaboration] WebRTC diagnostic log write failed');
        }
      }
    } finally {
      this.draining = undefined;
    }
  }
}

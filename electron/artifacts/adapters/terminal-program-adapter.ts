import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { TerminalRuntimeTracker } from '../../terminal-runtime-tracker.js';
import type { ArtifactDescriptor, ArtifactSurfaceAdapter } from '../surface-types.js';
import { ROOM_HISTORY_LIMIT } from '../room-versions.js';
import type { ArtifactEvidencePacket } from '../evidence-types.js';

export const terminalIdPattern = /^[a-zA-Z0-9._-]{1,128}$/;
export type TerminalFrame = {
  lines: string[];
  ansi: string;
  cols: number;
  rows: number;
  revision: string;
  alive: boolean;
};
type Workspace = ArtifactEvidencePacket['workspace'];
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function terminalPacket(
  d: ArtifactDescriptor,
  workspace: Workspace,
  frame: TerminalFrame,
  startRow: number,
  endRow: number,
  revision: string,
): ArtifactEvidencePacket {
  if (
    d.kind !== 'terminal-cli' ||
    !terminalIdPattern.test(d.entry) ||
    revision !== frame.revision ||
    !Number.isSafeInteger(startRow) ||
    !Number.isSafeInteger(endRow) ||
    startRow < 1 ||
    endRow < startRow ||
    endRow > frame.lines.length ||
    endRow - startRow >= 200
  )
    throw Error('终端画面已变化或选区无效');
  const content = frame.lines.slice(startRow - 1, endRow).join('\n');
  if (!content.trim()) throw Error('所选行没有文字');
  const { artifactId, entry, kind, title, snapshotId } = d;
  return {
    schemaVersion: 1,
    frozen:snapshotId!=='working',
    packetId: randomUUID(),
    token: randomUUID(),
    createdAt: Date.now(),
    workspace,
    artifact: { artifactId, entry, kind, title },
    snapshotId,
    label: '终端第 ' + startRow + '–' + endRow + ' 行',
    selection: { type: 'terminal-range', ptyId: d.entry, startRow, endRow, cols: frame.cols },
    sceneState: { revision },
    excerpts: [
      {
        id: 'e1',
        file: d.entry,
        startLine: startRow,
        endLine: endRow,
        content: content.slice(0, 8000),
        truncated: content.length > 8000,
      },
    ],
  };
}
export class TerminalProgramAdapter implements ArtifactSurfaceAdapter {
  readonly id = 'terminal-cli';
  readonly supportedKinds = ['terminal-cli'] as const;
  private history = new Map<string, TerminalFrame>();
  constructor(private tracker: TerminalRuntimeTracker) {}
  private async checked(root: string, entry: string) {
    if (!terminalIdPattern.test(entry) || !entry.startsWith('local-'))
      throw Error('终端 ID 无效');
    const session = this.tracker.getTerminal(entry);
    if (!session?.alive || !session.cwdKnown || session.cliId || (await realpath(session.cwd)) !== root)
      throw Error('当前项目无法访问该终端');
    return session;
  }
  async descriptor(workspaceRoot: string, entry: string): Promise<ArtifactDescriptor> {
    const session = await this.checked(workspaceRoot, entry);
    return {
      artifactId: hash([workspaceRoot, 'terminal-cli', entry, session.createdAt]),
      workspaceRoot,
      entry,
      kind: 'terminal-cli',
      renderHost: 'renderer-xterm',
      title: '终端 · ' + entry.slice(-8),
      snapshotId: 'working',
      capabilities: {
        selectable: true,
        highlightable: true,
        snapshotSwitchable: true,
        sceneRestorable: true,
      },
    };
  }
  async detect({ workspaceRoot }: { workspaceRoot: string }) {
    const list = await Promise.all(
      this.tracker
        .listTerminals()
        .filter((t) => !t.cliId)
        .map((t) => this.descriptor(workspaceRoot, t.ptyId).catch(() => null)),
    );
    return list.filter((t) => t !== null);
  }
  private sessions = new Map<string, string>();
  async bind(root: string, entry: string, instance: string) {
    const d = await this.descriptor(root, entry);
    const artifactId = hash([d.artifactId, instance]);
    this.sessions.set(artifactId, d.artifactId);
    return { ...d, artifactId };
  }
  unbind(d: ArtifactDescriptor) {
    this.sessions.delete(d.artifactId);
  }
  private key(d: ArtifactDescriptor) {
    return d.artifactId + ':' + d.snapshotId;
  }
  async frame(d: ArtifactDescriptor): Promise<TerminalFrame> {
    if (d.snapshotId !== 'working') {
      const frame = this.history.get(this.key(d));
      if (!frame) throw Error('此版本没有保存终端画面');
      return frame;
    }
    const current = await this.descriptor(d.workspaceRoot, d.entry);
    const session = this.sessions.get(d.artifactId) ?? d.artifactId;
    if (current.artifactId !== session) throw Error('终端会话已变更');
    const currentSession = this.tracker.getTerminal(d.entry);
    if (
      !currentSession?.alive ||
      !currentSession.cwdKnown ||
      currentSession.cliId ||
      hash([d.workspaceRoot, 'terminal-cli', d.entry, currentSession.createdAt]) !== session ||
      (await realpath(currentSession.cwd)) !== d.workspaceRoot
    )
      throw Error('终端会话已变更');
    const live = this.tracker.getTerminal(d.entry);
    if (
      !live?.alive ||
      !live.cwdKnown ||
      live.cliId ||
      live.createdAt !== currentSession.createdAt ||
      live.cwd !== currentSession.cwd
    )
      throw Error('终端会话已变更');
    const data = this.tracker.artifactScreen(d.entry);
    if (!data?.alive) throw Error('终端已关闭');
    const { lines } = data;
    const ansi = lines.map((l) => l.ansi).join('\r\n');
    return {
      lines: lines.map((l) => l.text),
      ansi,
      revision: hash([d.artifactId, ansi, data.cols, data.rows]),
      cols: data.cols,
      rows: data.rows,
      alive: data.alive,
    };
  }
  private versions = new Map<string, { snapshotId: string; frameId: string; createdAt: number }>();
  // Map insertion order is the capture order, even when a workspace digest recurs.
  frameHistory(d: ArtifactDescriptor) {
    return [...this.versions]
      .filter(([key]) => key.startsWith(d.artifactId + ':') && this.history.has(key))
      .map(([, frame]) => frame);
  }
  frames(d: ArtifactDescriptor, snapshotId: string) {
    return this.frameHistory(d).filter(v => v.snapshotId === snapshotId).map(v => v.frameId);
  }
  baseVersion(d: ArtifactDescriptor) {
    return this.versions.get(this.key(d))?.snapshotId ?? d.snapshotId;
  }
  freeze(d: ArtifactDescriptor, snapshotId: string, frame: TerminalFrame) {
    const frameId =
      this.sessions.has(d.artifactId) || this.has(d, snapshotId)
        ? hash([snapshotId, randomUUID()])
        : snapshotId;
    const key = this.key({ ...d, snapshotId: frameId });
    const own = [...this.history.keys()].filter(k => k.startsWith(d.artifactId + ':'));
    const old = own.length >= ROOM_HISTORY_LIMIT ? own[0]
      : this.history.size >= 64 ? this.history.keys().next().value : undefined;
    if (old) {
      this.history.delete(old);
      this.versions.delete(old);
    }
    this.history.set(key, { ...frame, lines: [...frame.lines], alive: false });
    this.versions.set(key, { snapshotId, frameId, createdAt: Date.now() });
    return frameId;
  }
  has(d: ArtifactDescriptor, snapshotId: string) {
    return this.history.has(this.key({ ...d, snapshotId }));
  }
  async prepare(d: ArtifactDescriptor, opts: { snapshotId: string }) {
    const descriptor = { ...d, snapshotId: opts.snapshotId };
    await this.frame(descriptor);
    return { instanceId: randomUUID(), descriptor, url: '' };
  }
  async dispose(_id: string) {}
}

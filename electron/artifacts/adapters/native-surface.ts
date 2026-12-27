import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { safeSourceTitle } from '../probe-guard.js';
import type { ArtifactSurfaceAdapter, ArtifactDescriptor } from '../surface-types.js';
export type Source = {
  geometry?: (signal: AbortSignal) => Promise<string>;
  guard?: () => Promise<void>;
  expires?: number;
  valid?: (root: string) => boolean;
  picker?: boolean;
  transport?: string;
  id: string;
  name: string;
  platform: 'desktop' | 'ios' | 'android';
};
export type Runner = (tool: string, args: string[], signal?: AbortSignal) => Promise<Buffer>;
export const run: Runner = (tool, args, signal) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ADB_SERVER_SOCKET;
    delete env.ANDROID_ADB_SERVER_ADDRESS;
    delete env.ANDROID_ADB_SERVER_PORT;
    execFile(
      tool,
      args,
      {
        env,
        signal,
        timeout: 6000,
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 24 * 1024 * 1024,
        killSignal: 'SIGKILL',
      },
      (e, b) => (e ? reject(Error('工具不可用或模拟器已断开')) : resolve(b)),
    );
  });
export const adb = join(
  process.env.ANDROID_SDK_ROOT ||
    process.env.ANDROID_HOME ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Android','Sdk')) ||
    join(
      homedir(),
      process.platform === 'darwin'
        ? 'Library/Android/sdk'
        : process.platform === 'win32'
          ? 'AppData/Local/Android/Sdk'
          : 'Android/Sdk',
    ),
  'platform-tools',
  process.platform === 'win32' ? 'adb.exe' : 'adb',
);
const local = ['-H', '127.0.0.1', '-P', '5037'];
export async function simulators(
  platform: 'ios' | 'android',
  exec = run,
  signal?: AbortSignal,
): Promise<Source[]> {
  if (platform === 'ios') {
    const data = JSON.parse(
      (await exec('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'booted', '--json'], signal)).toString(),
    );
    return Object.values(
      data.devices as Record<
        string,
        { udid: string; lastBootedAt?: string; state: string; isAvailable: boolean; name: string }[]
      >,
    )
      .flat()
      .filter(
        (d) =>
          d.state === 'Booted' &&
          d.isAvailable &&
          !!d.lastBootedAt &&
          Number.isFinite(Date.parse(d.lastBootedAt)) &&
          z.uuid().safeParse(d.udid).success,
      )
      .map((d) => ({ id: d.udid, name: d.name, transport: d.lastBootedAt, platform }));
  }
  const devices = (await exec(adb, [...local, 'devices', '-l'], signal)).toString().split(/\r?\n/);
  const result: Source[] = [];
  for (const line of devices) {
    const match = /^(emulator-\d{4,5})\s+device\s+(?:.*\s)?transport_id:([1-9]\d*)\s*$/.exec(line);
    if (!match) continue;
    const id = match[1],
      transport = match[2];
    const name = (await exec(adb, [...local, '-t', transport, 'emu', 'avd', 'name'], signal))
      .toString()
      .trim()
      .split(/\r?\n/);
    if (name[0] && name.at(-1) === 'OK') result.push({ id, name: name[0], transport, platform });
  }
  return result;
}
export async function simulatorFrame(source: Source, signal: AbortSignal, exec = run, allowed = () => true) {
  signal.throwIfAborted();
  if (
    source.platform === 'desktop' ||
    !(await simulators(source.platform, exec, signal)).some(
      (s) =>
        s.id === source.id &&
        s.name === source.name &&
        !!source.transport &&
        source.transport === s.transport,
    )
  )
    throw Error('已断开，请重新选择模拟器');
  signal.throwIfAborted();
  if (!allowed()) throw Error('授权已过期');
  const bytes =
    source.platform === 'ios'
      ? await exec('/usr/bin/xcrun', ['simctl', 'io', source.id, 'screenshot', '--type=png', '-'], signal)
      : await exec(adb, [...local, '-t', source.transport!, 'exec-out', 'screencap', '-p'], signal);
  signal.throwIfAborted();
  if (
    bytes.length < 24 ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    !bytes.readUInt32BE(16) ||
    !bytes.readUInt32BE(20) ||
    bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 32000000
  )
    throw Error('模拟器画面无效');
  const after = await simulators(source.platform, exec, signal);
  signal.throwIfAborted();
  if (!after.some((s) => s.id === source.id && s.name === source.name && s.transport === source.transport))
    throw Error('模拟器连接已变化');
  return bytes;
}
export function safeSource(s: Source) {
  return (
    safeSourceTitle(s.name) &&
    (s.platform !== 'desktop' || (s.picker && s.id === 'windows-bound-item') || /^window:\d+:\d+$/.test(s.id))
  );
}
export class NativeWindowSurfaceAdapter implements ArtifactSurfaceAdapter {
  readonly id: string = 'native-window';
  readonly supportedKinds: readonly ArtifactDescriptor['kind'][] = ['native-window'];
  async detect() {
    return [];
  }
  async prepare(d: ArtifactDescriptor, { snapshotId }: { snapshotId: string }) {
    if (snapshotId !== 'working' || !this.supportedKinds.includes(d.kind))
      throw Error('外部画面只支持实时预览');
    return { instanceId: randomUUID(), descriptor: d, url: '' };
  }
  async dispose(_id: string) {}
}
export class MobileSimulatorAdapter extends NativeWindowSurfaceAdapter {
  readonly id = 'mobile-simulator';
  readonly supportedKinds = ['mobile-simulator'] as const;
}
export class SourceGrants {
  private grants = new Map<string, { root: string; source: Source; expires: number }>();
  clear() {
    this.grants.clear();
  }
  issue(root: string, sources: Source[]) {
    for (const [k, v] of this.grants) if (v.expires < Date.now()) this.grants.delete(k);
    return sources
      .filter(safeSource)
      .slice(0, 200)
      .map((source) => {
        const entry = randomUUID();
        this.grants.set(entry, { source, root, expires: Date.now() + 60000 });
        return {
          entry,
          name: source.picker
            ? source.name
            : source.name + ' · ' + (source.id.split(':')[1] ?? source.id).slice(-6),
        };
      });
  }
  take(root: string, entry: string, kind: string) {
    const grant = this.grants.get(entry);
    this.grants.delete(entry);
    if (
      !grant ||
      !safeSource(grant.source) ||
      grant.root !== root ||
      grant.expires <= Date.now() ||
      kind !== (grant.source.platform === 'desktop' ? 'native-window' : 'mobile-simulator')
    )
      throw Error('授权过期，请重新选择来源');
    const source = { ...grant.source };
    Object.defineProperty(source, 'expires', { value: grant.expires });
    Object.defineProperty(source, 'valid', {
      value: (cwd: string) => cwd === grant.root && Date.now() < grant.expires,
    });
    return source;
  }
}
export function nativeDescriptor(workspaceRoot: string, source: Source, entry: string): ArtifactDescriptor {
  const desktop = source.platform === 'desktop';
  return {
    workspaceRoot,
    entry,
    artifactId: createHash('sha256')
      .update(JSON.stringify([workspaceRoot, source]))
      .digest('hex'),
    kind: desktop ? 'native-window' : 'mobile-simulator',
    renderHost: 'web-contents-view',
    title: desktop ? '窗口预览' : source.name + ' · 模拟器预览',
    snapshotId: 'working',
    capabilities: {
      selectable: true,
      highlightable: true,
      snapshotSwitchable: false,
      sceneRestorable: false,
    },
  };
}
const unit = z.number().min(0).max(1);
export const confirmedCrop = z.strictObject({
  confirmed: z.literal(true),
  width: z.int().positive().max(16384),
  height: z.int().positive().max(16384),
  rect: z
    .strictObject({ x: unit, y: unit, width: unit.positive(), height: unit.positive() })
    .refine((r) => r.x + r.width <= 1.0000001 && r.y + r.height <= 1.0000001),
  png: z
    .string()
    .max(3000000)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/),
});

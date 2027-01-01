import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileDurable } from '../persistence/durable-file-write.js';
import type { WorkstreamStore } from '../workstream/workstream-store.js';
import { RoomHistory } from './room-turn.js';
import { roomProduct, sameProduct, type DirectoryCommand, type RoomAddress, type RoomProject,
  type RoomSelection } from '../artifacts/room-directory.js';
import type { ArtifactDescriptor } from '../artifacts/surface-types.js';

const room = z.strictObject({
  id: z.uuid(), title: z.string().min(1), pinned: z.boolean(), primary: roomProduct.optional(),
  original: z.string().min(1).optional(), unopened: z.literal(true).optional(),
});
const project = z.strictObject({
  id: z.string().min(1), title: z.string().optional(), pinned: z.boolean(), hidden: z.boolean(),
  selected: z.uuid().optional(), rooms: z.array(room), runMode: z.enum(['confirm', 'auto']).optional(),
});
const schema = z.strictObject({
  version: z.literal(1), projects: z.array(project), claimed: z.array(z.string()), purge: z.array(z.string()),
}).refine(state => {
  const rooms = state.projects.flatMap(p => p.rooms);
  const keys = [...rooms.map(historyKey), ...state.purge];
  return new Set(keys).size === keys.length && new Set(rooms.map(r => r.id)).size === rooms.length &&
    new Set(state.projects.map(p => p.id)).size === state.projects.length &&
    state.projects.every(p => (!p.hidden || !p.rooms.length) && (!p.selected || p.rooms.some(r => r.id === p.selected))) &&
    rooms.every(r => !r.original || state.claimed.includes(r.original));
});
type State = z.infer<typeof schema>;
type Entry = z.infer<typeof room>;
function historyKey(r: Entry) { return r.original ?? 'room:' + r.id; }
function fresh(title = '项目讨论室'): Entry { return { id: randomUUID(), title, pinned: false, unopened: true }; }
function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every(id => b.includes(id));
}
function first(p: RoomProject) {
  const r = fresh();
  p.rooms.push(r);
  p.selected = r.id;
}
function view(s: State): RoomProject[] {
  return s.projects.map(p => ({ ...p, rooms: p.rooms.map(({ original, unopened, ...r }) => r) }));
}

// Wake recovery runs before the shell opens. Read only the committed index:
// no import, purge or project creation, and no inferred deletion on a read error.
export async function initialRoomRemovalCheck(dir: string) {
  const projects = new Map<string, Set<string>>();
  try {
    const data = schema.parse(JSON.parse(await readFile(join(dir, 'directory.json'), 'utf8')));
    for (const p of data.projects) projects.set(p.id, new Set(p.rooms.map(r => r.id)));
  } catch { /* The directory itself reports invalid data when opened. */ }
  return (a: RoomAddress) => projects.get(a.workstreamId)?.has(a.roomId) === false;
}

// One atomic index owns all mappings. Adopt the old file pair by reference:
// no lossy parse/re-serialization, no copied messages and no second importer.
export class RoomDirectory {
  private state?: State;
  private tail = Promise.resolve();
  private file: string;
  constructor(private dir: string, private store: WorkstreamStore,
    private original: (id: string, root: string) => Promise<string>) {
    this.file = join(dir, 'directory.json');
  }
  private serialize<T>(action: () => Promise<T>) {
    const work = this.tail.then(action);
    this.tail = work.then(() => {}, () => {});
    return work;
  }
  private async publish(next: State) {
    schema.parse(next);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileDurable(this.file + '.' + randomUUID(), this.file, JSON.stringify(next), 0o600);
    this.state = next;
  }
  private async cleanup() {
    const s = this.state!;
    if (!s.purge.length) return;
    for (const key of s.purge) await new RoomHistory(this.dir, key).remove();
    await this.publish({ ...s, purge: [] });
  }
  private async load() {
    if (!this.state) {
      try { this.state = schema.parse(JSON.parse(await readFile(this.file, 'utf8'))); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('讨论室目录读取失败，原始记录已保留，请检查后重试。');
        this.state = { version: 1, projects: [], claimed: [], purge: [] };
      }
    }
    await this.cleanup();
    const next = structuredClone(this.state);
    const all = this.store.listWorkstreams().filter(w => !w.isDefault && w.repos.length === 1);
    const missing = all.filter(w => w.status === 'active' && !next.projects.some(p => p.id === w.id));
    if (missing.length) {
      const origins = await Promise.all(all.map(w => this.original(w.id, w.repos[0].rootPath)));
      for (const ws of missing) {
        const key = origins[all.indexOf(ws)];
        const r = fresh();
        let runMode: 'auto' | 'confirm' | undefined;
        if (!next.claimed.includes(key)) {
          const legacy = new RoomHistory(this.dir, key);
          if (await legacy.exists()) {
            if (origins.filter(k => k === key).length !== 1)
              throw Error('多个项目指向同一份旧讨论，请核实目录归属后重试。原始记录已保留。');
            const [, meta] = await Promise.all([legacy.load(), legacy.metadata()]);
            runMode = meta.runMode;
            r.original = key;
            delete r.unopened;
          }
          next.claimed.push(key);
        }
        next.projects.push({ id: ws.id, pinned: false, hidden: false, rooms: [r], selected: r.id, runMode });
      }
      await this.publish(next);
    }
    return structuredClone(this.state);
  }
  private project(s: State, id: string) {
    const ws = this.store.getWorkstream(id);
    const p = s.projects.find(p => p.id === id);
    if (!p || !ws || ws.isDefault || ws.repos.length !== 1 || ws.status !== 'active')
      throw Error('项目已变化，请重新打开。');
    return { p, ws };
  }
  private find(a: RoomAddress) {
    const p = this.state?.projects.find(p => p.id === a.workstreamId && !p.hidden);
    return p?.rooms.find(r => r.id === a.roomId);
  }
  alive(a: RoomAddress) { return !!this.find(a); }
  // An unloaded directory is not evidence of deletion.
  removed(a: RoomAddress) {
    return this.state?.projects.some(p => p.id === a.workstreamId && !this.find(a));
  }
  runMode(id: string) {
    return this.state?.projects.find(p => p.id === id)?.runMode ?? 'confirm';
  }
  setRunMode(address: RoomAddress, value: 'confirm' | 'auto', current: () => boolean) {
    return this.serialize(async () => {
      const next = await this.load();
      const { p } = this.project(next, address.workstreamId);
      if (!this.alive(address) || !current()) throw Error('讨论室已切换。');
      p.runMode = value;
      await this.publish(next);
    });
  }
  history(a: RoomAddress) {
    const r = this.find(a);
    if (!r) throw Error('讨论室已删除或已切换。');
    return new RoomHistory(this.dir, historyKey(r), () => this.alive(a));
  }
  managed(root: string) {
    return this.store.listWorkstreams().some(w => !w.isDefault && w.repos.length === 1 &&
      w.repos[0].rootPath === root && (w.status === 'active' || this.state?.projects.some(p => p.id === w.id))) ||
      !!this.state?.claimed.includes(root);
  }
  command(input: DirectoryCommand, removed?: (ids: string[]) => void) {
    return this.serialize(async () => {
      const next = await this.load();
      if (input.op === 'list') return { projects: view(next) };
      const { p, ws } = this.project(next, input.workstreamId);
      if (input.op === 'reopen') {
        if (p.hidden) {
          p.hidden = false;
          p.pinned = false;
          delete p.title;
          first(p);
        }
      } else {
        const target = input.roomId ? p.rooms.find(r => r.id === input.roomId) : p;
        if (!target || p.hidden) throw Error('项目或讨论室已删除。');
        if (input.op === 'rename') target.title = input.title;
        else if (input.op === 'pin') target.pinned = input.pinned;
        else {
          const victims = p.rooms.filter(r => !input.roomId || input.roomId === r.id);
          const ids = victims.map(r => r.id);
          if (!input.confirmed || !sameIds(ids, input.rooms) || input.title !== (target.title ?? ws.title))
            throw Error('删除范围或名称已变化，请重新确认。');
          next.purge.push(...victims.map(historyKey));
          p.rooms = p.rooms.filter(r => !ids.includes(r.id));
          if (!input.roomId) p.hidden = true;
          if (p.selected && ids.includes(p.selected)) p.selected = p.rooms[0]?.id;
          // Commit the tombstone before retiring views. A crash after this point
          // retries exactly these files and never rediscovers their old key.
          await this.publish(next);
          removed?.(ids);
          await this.cleanup();
          return { projects: view(this.state!) };
        }
      }
      await this.publish(next);
      return { projects: view(next) };
    });
  }
  select(input: RoomSelection, d: ArtifactDescriptor, current: () => boolean, detached = false, validateInitial?: () => RoomSelection['initialMain'] | void) {
    return this.serialize(async () => {
      const next = await this.load();
      const { p, ws } = this.project(next, input.workstreamId);
      if (!current() || p.hidden || ws.repos[0].rootPath !== d.workspaceRoot ||
          this.store.getActiveWorkstreamId() !== p.id) throw Error('项目或产物已切换。');
      const creating = input.roomId === 'new';
      const r = creating ? fresh() : p.rooms.find(r => r.id === input.roomId);
      if (!r || (creating && detached)) throw Error('讨论室已变化，请重试。');
      const primary = d.kind === 'room-centered' ? undefined : roomProduct.parse({ kind: d.kind, entry: d.entry });
      if (input.unavailable && (primary || !r.primary || creating)) throw Error('无法确认原主产物。');
      if (!detached && !input.unavailable && r.primary && !sameProduct(r.primary, primary)) throw Error('主产物已固定，请在左侧切换或新建讨论室。');
      if (!r.primary && primary) {
        const matches = p.rooms.filter(other => sameProduct(other.primary, primary)).map(other => other.id);
        if (!sameIds(matches, input.sharedWith ?? [])) throw Error('共用这份产物的讨论室已变化，请重新选择。');
        r.primary = primary;
      }
      if (creating) {
        const label = primary ? primary.entry.split('/').at(-1) || d.title : '新讨论室';
        r.title = label;
        for (let i = 2; p.rooms.some(other => other.title === r.title); i++) r.title = label + ' · ' + i;
        p.rooms.push(r);
      }
      if (r.unopened && !detached && !input.unavailable) {
        const initial = validateInitial?.() ?? input.initialMain;
        await new RoomHistory(this.dir, historyKey(r)).initializeMain(initial ?? {});
        delete r.unopened;
      }
      p.selected = r.id;
      if (!current()) throw Error('项目或产物已切换。');
      if (JSON.stringify(next) !== JSON.stringify(this.state)) await this.publish(next);
      return { address: { workstreamId: p.id, roomId: r.id }, projects: view(next) };
    });
  }
}

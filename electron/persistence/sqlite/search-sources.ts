import { boardVisible, type SearchScope } from '../board-access.js';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { redactSecretLike } from '../../project-brain/memory-secrets.js';
import { sharedSpacePathProblem, sharedSpaceWorkstreamProblem } from '../shared-space-paths.js';

export type Document = { key: string; owner: string; body: string; digest: string; label: string };
const page = 256;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const projectId = /^[a-f0-9-]{36}$/i;
const session = `JOIN agent_sessions s ON s.id=t.session_id AND s.closed_at IS NULL
  JOIN workstreams w ON w.id=s.workstream_id AND w.provisional=0
  AND (s.kind='direct' OR EXISTS(SELECT 1 FROM workstream_agents a WHERE a.id=s.agent_id
    AND a.workstream_id=s.workstream_id AND a.archived IS NOT 'computer-deleted'
    AND (s.kind<>'swarm-member' OR a.swarm_id=s.swarm_id)))`;

function directory(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
}

// Re-read a candidate through its primary key, including its visibility predicates. No field
// supplied by search.db is trusted as a path, a preview, or proof of a live owner.
export class Sources {
  private readonly statements = new Map<string, StatementSync>();
  constructor(readonly root: string, readonly runtime: DatabaseSync, readonly app: DatabaseSync, public secrets: string[]) {}

  private sql(query: string) {
    let stmt = this.statements.get(query);
    if (!stmt) this.statements.set(query, stmt = this.runtime.prepare(query));
    return stmt;
  }

  private file(name: string, parts: string[]) {
    let path = join(this.root, name);
    if (!directory(path)) return;
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if (!directory(path)) return;
    }
    path = join(path, parts.at(-1)!);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) return;
    try { return readFileSync(path, 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }

  private memory(path: string) {
    if (path === 'USER_MEMORY.md') return this.file('memory', [path]);
    const [id, ...rest] = path.split('/');
    if (!projectId.test(id) || sharedSpacePathProblem(path) ||
        !/^(?:MEMORY\.md|memory\/(?:journal\/)?[^./][^/]*\.md)$/.test(rest.join('/')) ||
        !this.app.prepare('SELECT 1 FROM memory_projects WHERE project_id=?').get(id)) return;
    return this.file('memory', [id, ...rest]);
  }

  *files() {
    yield JSON.stringify(['memory', 'USER_MEMORY.md']);
    for (const { project_id } of this.app.prepare('SELECT project_id FROM memory_projects').all()) {
      const id = String(project_id);
      if (!projectId.test(id)) continue;
      yield JSON.stringify(['memory', id + '/MEMORY.md']);
      let path = this.root;
      for (const part of ['memory', id, 'memory', 'journal']) {
        path = join(path, part);
        if (!directory(path)) break;
        if (path === join(this.root, 'memory', id, 'memory') || part === 'journal') {
          for (const name of readdirSync(path)) {
            if (name.endsWith('.md')) yield JSON.stringify(['memory', id + '/memory/' + (part === 'journal' ? 'journal/' : '') + name]);
          }
        }
      }
    }
    for (const row of this.runtime.prepare("SELECT id FROM shared_space_docs WHERE mime IN ('text/markdown','text/plain')").all()) {
      yield JSON.stringify(['space', row.id]);
    }
  }

  // No cursor survives a yield. Changes committed during the scan are replayed from its start.
  *pages() {
    for (const [table, expression, filter] of [
      ['session_turns', "json_array('prompt',session_id,turn_key)", '1'],
      ['session_items', "json_array('message',session_id,turn_key,item_id)", "kind='message'"],
      ['tasks', "json_array('task',workstream_id,task_id)", 'deleted_at IS NULL'],
    ]) {
      const stmt = this.runtime.prepare(`SELECT rowid,${expression} AS key FROM ${table} WHERE rowid>? AND ${filter} ORDER BY rowid LIMIT ?`);
      let cursor = 0;
      for (;;) {
        const rows = stmt.all(cursor, page);
        if (!rows.length) break;
        cursor = Number(rows.at(-1)!.rowid);
        yield rows.map(r => String(r.key));
      }
    }
    const board = this.runtime.prepare(`SELECT workstream_id,seq,json_array('board',workstream_id,seq) AS key
      FROM board_events WHERE (workstream_id,seq)>(?,?) ORDER BY workstream_id,seq LIMIT ?`);
    let ws = '', seq = 0;
    for (;;) {
      const rows = board.all(ws, seq, page);
      if (!rows.length) break;
      ws = String(rows.at(-1)!.workstream_id);
      seq = Number(rows.at(-1)!.seq);
      yield rows.map(r => String(r.key));
    }
  }

  read(key: string, scope?: SearchScope): Document | undefined {
    const [kind, a, b, c] = JSON.parse(key);
    let label: string, text: string | undefined, owner = '';
    switch (kind) {
      case 'prompt':
      case 'message': {
        const prompt = kind === 'prompt';
        const row = prompt
          ? this.sql(`SELECT s.workstream_id,s.agent_id,t.header AS data FROM session_turns t ${session}
              WHERE t.session_id=? AND t.turn_key=?`).get(a,b)
          : this.sql(`SELECT s.workstream_id,s.agent_id,i.payload AS data FROM session_items i JOIN session_turns t USING(session_id,turn_key) ${session}
              WHERE i.session_id=? AND i.turn_key=? AND i.item_id=? AND i.kind='message'`).get(a,b,c);
        if (!row || scope && (row.workstream_id !== scope.workstreamId || !row.agent_id ||
            scope.turns.get(b) !== row.agent_id)) return;
        const data = JSON.parse(String(row.data));
        if (prompt ? data.origin === 'system' || !data.prompt : !['user','assistant'].includes(data.role)) return;
        const field = prompt ? 'prompt' : 'text';
        text = data[field];
        if (data.fullText?.[field]) {
          const chunks = this.sql(`SELECT text FROM session_blobs WHERE session_id=? AND turn_key=? AND item_id=? AND field=? ORDER BY chunk`)
            .all(a,b,c ?? '',field);
          text = chunks.map(x => x.text).join('');
          if (text.length !== data.fullText[field]) return;
        }
        owner = JSON.stringify(['session', a]);
        label = prompt || data.role === 'user' ? '我的消息' : '助手消息';
        break;
      }
      case 'task': {
        if (scope && (scope.workstreamId !== a || !scope.tasks.has(b))) return;
        const row = this.sql(`SELECT t.title,t.notes FROM tasks t JOIN workstreams w ON w.id=t.workstream_id AND w.provisional=0
          WHERE t.workstream_id=? AND task_id=? AND deleted_at IS NULL`).get(a,b);
        if (!row) return;
        label = '任务 ' + b;
        text = row.title + '\n' + row.notes;
        break;
      }
      case 'board': {
        const row = this.sql(`SELECT e.summary,e.task_id,e.kind,e.channel,e.refs,e.from_actor FROM board_events e JOIN workstreams w ON w.id=e.workstream_id AND w.provisional=0
          WHERE e.workstream_id=? AND e.seq=? AND (e.task_id IS NULL OR EXISTS
          (SELECT 1 FROM tasks WHERE workstream_id=e.workstream_id AND task_id=e.task_id AND deleted_at IS NULL))`).get(a,b);
        if (!row) return;
        if (scope && !boardVisible(scope, {
          workstreamId: a, kind: String(row.kind), channel: String(row.channel),
          from: String(row.from_actor), summary: String(row.summary),
          taskId: row.task_id === null ? null : String(row.task_id), refs: JSON.parse(String(row.refs)),
        })) return;
        if (row.task_id) owner = JSON.stringify(['task', a, row.task_id]);
        label = '看板 #' + b;
        text = String(row.summary);
        break;
      }
      case 'space': {
        const row = this.sql(`SELECT workstream_id,path FROM shared_space_docs d JOIN workstreams w ON w.id=d.workstream_id AND w.provisional=0
          WHERE d.id=? AND mime IN ('text/markdown','text/plain')`).get(a);
        if (!row || sharedSpaceWorkstreamProblem(row.workstream_id) || sharedSpacePathProblem(row.path)) return;
        if (scope && (row.workstream_id !== scope.workstreamId ||
            String(row.path).toLowerCase().startsWith('system/overflow/') && !scope.overflow.has(String(row.path)))) return;
        label = '共享空间 · ' + row.path;
        text = this.file('shared-space', [String(row.workstream_id), ...String(row.path).split('/')]);
        break;
      }
      case 'memory':
        label = '记忆 · ' + a;
        text = this.memory(a);
        break;
      default: return;
    }
    if (!text || typeof text !== 'string') return;
    const clean = (s: string) => redactSecretLike(s, this.secrets)
      .replace(/\b(?:authorization|cookie|set-cookie|proxy-authorization)\s*:\s*[^\r\n]+/gi, '[redacted]')
      .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[redacted]')
      .replace(/\b(?:[a-f\d]{64}|(?:sk-|gh[pousr]_|glpat-|github_pat_|xox[baprs]-)[\w-]+|Bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gi, '[redacted]');
    if (kind === 'memory' && clean(label) !== label) return;
    label = clean(label);
    const body = (kind === 'prompt' || kind === 'message' ? '' : label) + '\n' + clean(text);
    return { key, body, label, owner, digest: hash(body) };
  }
}

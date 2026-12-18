import type { DatabaseSync } from 'node:sqlite';
import { StorageError } from './errors.js';
import type { Kind } from './files.js';

// Keys only, never a second copy of a payload. Cascades fire the same DELETE triggers.
// AUTOINCREMENT preserves the committed high-water even if the tail of the feed disappears.
type Source = [table: string, kind: string, fields: string, filter?: string];
const sources: Record<Kind, Source[]> = {
  'app-state': [
    ['memory_projects', 'project', 'project_id'],
    ['file_operations', 'file', 'path'],
  ],
  runtime: [
    ['session_turns', 'prompt', 'session_id turn_key'],
    ['session_items', 'message', 'session_id turn_key item_id', "kind='message'"],
    ['session_blobs', 'text', 'session_id turn_key item_id', "field IN ('prompt','text')"],
    ['tasks', 'task', 'workstream_id task_id'],
    ['board_events', 'board', 'workstream_id seq'],
    ['shared_space_docs', 'space', 'id'],
    ['agent_sessions', 'session', 'id', 'closed_at IS NOT NULL'],
  ],
};

function triggers(kind: Kind) {
  const definitions = new Map<string, string>();
  for (const [table, tag, fields, filter] of sources[kind]) {
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      const ref = action === 'DELETE' ? 'OLD' : 'NEW';
      const keys = fields.split(' ').map(name => `${ref}.${name}`).join(',');
      const name = `search_${tag}_${action}`;
      const guard = filter ? `WHEN ${ref}.${filter}` : '';
      const deleted = action === 'DELETE' || tag === 'session' ? '1' : tag === 'task' ? 'NEW.deleted_at IS NOT NULL' : '0';
      definitions.set(name, `CREATE TRIGGER ${name} AFTER ${action} ON ${table} ${guard} BEGIN
        INSERT INTO search_changes(key,removed) VALUES(json_array('${tag}',${keys}),${deleted});
      END`);
    }
  }
  // Keep a bounded replay window. Lagging consumers rebuild from the source tables.
  definitions.set('search_trim', `CREATE TRIGGER search_trim AFTER INSERT ON search_changes
    WHEN NEW.seq % 1024=0 BEGIN DELETE FROM search_changes WHERE seq<=NEW.seq-131072; END`);
  if (kind === 'runtime') {
    // Visibility can change without an edit to the message itself.
    for (const [name, event, condition] of [
      ['agent', 'UPDATE OF archived ON workstream_agents', "OLD.archived IS NOT NEW.archived AND NEW.archived='computer-deleted'"],
      ['discard', 'DELETE ON workstream_agents', '1'],
    ]) {
      definitions.set('search_' + name, `CREATE TRIGGER search_${name} AFTER ${event} WHEN ${condition} BEGIN
        INSERT INTO search_changes(key,removed) SELECT json_array('session',id),1 FROM agent_sessions
          WHERE workstream_id=OLD.workstream_id AND agent_id=OLD.id AND kind<>'direct';
      END`);
    }
    definitions.set('search_promote', `CREATE TRIGGER search_promote AFTER UPDATE OF provisional ON workstreams
      WHEN OLD.provisional=1 AND NEW.provisional=0 BEGIN
        INSERT INTO search_changes(key,removed) VALUES(json_array('promote',NEW.id),0);
      END`);
  }
  return definitions;
}

export function createSearchChanges(db: DatabaseSync, kind: Kind) {
  db.exec('CREATE TABLE search_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, removed INTEGER NOT NULL) STRICT');
  for (const sql of triggers(kind).values()) db.exec(sql);
}

export function verifySearchChanges(db: DatabaseSync, kind: Kind) {
  const rows = new Map(db.prepare("SELECT name,sql FROM sqlite_schema WHERE name GLOB 'search_*'").all().map(r => [r.name, r.sql]));
  if (!rows.has('search_changes') || [...triggers(kind)].some(([name, sql]) => rows.get(name) !== sql)) {
    throw new StorageError('INCOMPATIBLE', 'Missing search change feed');
  }
}

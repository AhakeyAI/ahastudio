import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { immediate } from './kernel.js';
import { StorageError } from './errors.js';
import { createDeliveryTables, deliveryRepository, recordAgentRecovery, verifyDeliveryTables } from './runtime-delivery.js';
import { SHARED_SPACE_MAX_DOC_BYTES, sharedSpacePathProblem, sharedSpaceWorkstreamProblem } from '../shared-space-paths.js';

// Worker-only repository for orchestration data in runtime.db: Workstreams, repo bindings, Swarms,
// agents, tasks, the board, the AskUser queue, Shared Space metadata and file intents, command
// receipts and domain revisions. Every write command runs inside one BEGIN IMMEDIATE transaction
// with no await, process, network or file write inside; callers perform file effects between the
// intent and finish commands (see electron/persistence/sqlite-shared-space.ts).

type Json = Record<string, unknown>;

// Mirrors of the domain unions in electron/workstream/workstream-types.ts and electron/swarm/swarm-types.ts.
// The persistence layer may not import either platform; tests/sqlite-p3a.test.mjs checks both stay equal.
export const WORKSTREAM_STATUSES = ['active', 'paused', 'archived'] as const;
export const AGENT_ROLES = ['orchestrator', 'task-agent', 'swarm-member', 'listener'] as const;
export const AGENT_STATUSES = ['idle', 'pending', 'running'] as const;
export const AGENT_WAITING_ON = ['permission', 'ask-user'] as const;
export const AGENT_ARCHIVE_STATES = ['computer-kept', 'computer-deleted'] as const;
export const AGENT_WORKSPACE_MODES = ['worktree', 'shared-folder', 'inherit', 'none'] as const;
export const LEGACY_POLICIES = ['read-only', 'workspace-write', 'full-auto'] as const;
export const POLICY_CAPS = [...LEGACY_POLICIES, 'ask', 'accept-edits', 'auto', 'full-access'] as const;
export const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
export const TASK_EXECUTION_MODES = ['standalone', 'swarm'] as const;
export const TASK_DELIVERY_TARGETS = ['local-main', 'pr-only', 'none'] as const;
export const TASK_LINK_KINDS = ['session', 'pr', 'document', 'url', 'experiment', 'swarm'] as const;
export const BOARD_EVENT_KINDS = ['task-transition', 'agent-message', 'agent-outcome', 'swarm-post', 'ask-user', 'doc-published', 'automation-run'] as const;
export const BOARD_REF_TYPES = ['task', 'doc', 'seq', 'pr', 'ask'] as const;
export const ASK_USER_STATUSES = ['pending', 'answered', 'superseded', 'dismissed', 'withdrawn'] as const;
export const SHARED_DOC_MIMES = ['text/markdown', 'text/plain', 'application/json', 'image/png', 'image/jpeg', 'image/gif',
  'image/webp', 'application/pdf', 'application/zip'] as const;
export const COMMENT_STATUSES = ['open', 'resolved'] as const;
export const SWARM_MODES = ['swarm', 'teamwork'] as const;
export const SWARM_PHASES = ['scoping', 'executing', 'completed'] as const;
export const SWARM_MEMBER_STATES = ['working', 'waiting', 'stopped', 'killed'] as const;
export const SWARM_MEMBER_ROLE_KINDS = ['member'] as const;
export const GIT_DELIVERY_CEILINGS = ['keep-changes', 'local-commit', 'push-branch', 'deliver-target'] as const;

export const DEFAULT_WORKSTREAM_ID = 'ws_default';
export const BOARD_PAGE_LIMIT = 200;
export const LIST_PAGE_LIMIT = 200;

const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(',');
const flag = (col: string, fallback?: 0 | 1) => `${col} INTEGER NOT NULL${fallback === undefined ? '' : ` DEFAULT ${fallback}`} CHECK(${col} IN (0,1))`;
const jsonOf = (col: string, type: 'array' | 'object', nullable = false) =>
  `${col} TEXT${nullable ? '' : ' NOT NULL'} CHECK(${nullable ? `${col} IS NULL OR ` : ''}(json_valid(${col}) AND json_type(${col})='${type}'))`;
const hex = (col: string, nullable = false) =>
  `${col} TEXT${nullable ? '' : ' NOT NULL'} CHECK(${nullable ? `${col} IS NULL OR ` : ''}(length(${col})=64 AND ${col} NOT GLOB '*[^0-9a-f]*'))`;
const ceiling = (col: string, nullable: boolean) => `${col} TEXT${nullable ? '' : ' NOT NULL'} CHECK(${nullable ? `${col} IS NULL OR ` : ''}(json_valid(${col})
  AND json_extract(${col},'$.policy') IN (${list(LEGACY_POLICIES)}) AND json_type(${col},'$.network') IN ('true','false')))`;
const gitColumns = `git_delivery_config TEXT CHECK(git_delivery_config IS NULL OR (json_valid(git_delivery_config)
    AND json_extract(git_delivery_config,'$.ceiling') IN (${list(GIT_DELIVERY_CEILINGS)}))),
  git_delivery_goal TEXT CHECK(git_delivery_goal IS NULL OR git_delivery_goal IN (${list(GIT_DELIVERY_CEILINGS)})),
  ${jsonOf('git_integration', 'object', true)}`;
const times = `created_at INTEGER NOT NULL CHECK(created_at >= 0), updated_at INTEGER NOT NULL CHECK(updated_at >= created_at)`;
const SAFE_ID = (col: string, max = 128) => `${col} TEXT NOT NULL CHECK(length(${col}) BETWEEN 1 AND ${max})`;
const DEFAULT_CEILING = '{"policy":"workspace-write","network":false}';

export function createOrchestrationTables(db: DatabaseSync, now = Date.now()) {
  db.exec(`
    CREATE TABLE workstreams(
      id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
      goal TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN (${list(WORKSTREAM_STATUSES)})),
      ${flag('is_default', 0)}, ${flag('provisional', 0)},
      position INTEGER NOT NULL DEFAULT 0,
      primary_repo_id TEXT, orchestrator_agent_id TEXT, orchestrator_cwd TEXT,
      host_id TEXT NOT NULL DEFAULT 'local' CHECK(length(host_id) BETWEEN 1 AND 64),
      ${flag('isolate_writable_tasks', 1)},
      member_ceiling TEXT NOT NULL DEFAULT '${DEFAULT_CEILING}' CHECK(json_valid(member_ceiling)
        AND json_extract(member_ceiling,'$.policy') IN (${list(LEGACY_POLICIES)}) AND json_type(member_ceiling,'$.network') IN ('true','false')),
      ${flag('auto_team', 1)}, ${flag('auto_cleanup', 1)},
      read_connectors TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(read_connectors) AND json_type(read_connectors)='array'),
      idle_dormancy_ms INTEGER NOT NULL DEFAULT 300000 CHECK(idle_dormancy_ms >= 0),
      swarm_max_turns_warning INTEGER NOT NULL DEFAULT 40 CHECK(swarm_max_turns_warning >= 0),
      ${gitColumns},
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK(next_task_number >= 1),
      next_board_seq INTEGER NOT NULL DEFAULT 1 CHECK(next_board_seq >= 1),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
      created_at INTEGER NOT NULL DEFAULT 0 CHECK(created_at >= 0), updated_at INTEGER NOT NULL DEFAULT 0 CHECK(updated_at >= created_at),
      archived_at INTEGER,
      CHECK((status='archived') = (archived_at IS NOT NULL)),
      CHECK(is_default=0 OR provisional=0),
      CHECK(provisional=0 OR (orchestrator_agent_id IS NULL AND primary_repo_id IS NULL)),
      CHECK(orchestrator_agent_id IS NULL OR orchestrator_cwd IS NOT NULL),
      FOREIGN KEY(id, primary_repo_id) REFERENCES workstream_repos(workstream_id, repo_id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(id, orchestrator_agent_id) REFERENCES workstream_agents(workstream_id, id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE UNIQUE INDEX one_default ON workstreams(is_default) WHERE is_default=1;
    CREATE INDEX workstreams_order ON workstreams(position, created_at);
    CREATE TRIGGER workstreams_keep_default BEFORE DELETE ON workstreams WHEN OLD.is_default=1
      BEGIN SELECT RAISE(ABORT, 'default workstream cannot be deleted'); END;
    CREATE TRIGGER workstreams_default_fixed BEFORE UPDATE OF is_default ON workstreams WHEN OLD.is_default<>NEW.is_default
      BEGIN SELECT RAISE(ABORT, 'default workstream is fixed'); END;

    CREATE TABLE workstream_app_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      active_workstream_id TEXT REFERENCES workstreams(id) ON DELETE SET NULL,
      revision INTEGER NOT NULL CHECK(revision >= 1), updated_at INTEGER NOT NULL) STRICT;

    CREATE TABLE workstream_repos(workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      ${SAFE_ID('repo_id')}, label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 200),
      root_path TEXT NOT NULL CHECK(length(root_path) > 0), root_key TEXT NOT NULL,
      default_branch TEXT NOT NULL CHECK(length(default_branch) BETWEEN 1 AND 200),
      host_id TEXT NOT NULL CHECK(length(host_id) BETWEEN 1 AND 64), position INTEGER NOT NULL,
      added_at INTEGER NOT NULL CHECK(added_at >= 0), removed_at INTEGER,
      PRIMARY KEY(workstream_id, repo_id)) STRICT;
    CREATE UNIQUE INDEX repos_active_root ON workstream_repos(workstream_id, root_key) WHERE removed_at IS NULL;

    CREATE TABLE swarms(${SAFE_ID('id')} PRIMARY KEY, workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      nested INTEGER NOT NULL DEFAULT 1 CHECK(nested IN (0,1)), retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1)),
      mode TEXT NOT NULL CHECK(mode IN (${list(SWARM_MODES)})), phase TEXT NOT NULL CHECK(phase IN (${list(SWARM_PHASES)})),
      title TEXT NOT NULL, objective TEXT NOT NULL, repo_root_path TEXT NOT NULL, target_branch TEXT NOT NULL,
      ${jsonOf('channels', 'array')}, ${jsonOf('peer_wake_counts', 'object')},
      budget_max_turns_warning INTEGER NOT NULL CHECK(budget_max_turns_warning >= 0),
      budget_total_turns INTEGER NOT NULL CHECK(budget_total_turns >= 0),
      budget_started_at INTEGER NOT NULL, budget_warned_at INTEGER,
      next_seq INTEGER NOT NULL CHECK(next_seq >= 1),
      coordinator_session_id TEXT, coordinator_seen_seq INTEGER CHECK(coordinator_seen_seq IS NULL OR coordinator_seen_seq >= 0),
      plan TEXT CHECK(plan IS NULL OR (json_valid(plan) AND json_type(plan)='object'
        AND COALESCE(json_extract(plan,'$.approvedBy'),'person')='person'
        AND (json_extract(plan,'$.approvedAt') IS NULL) = (json_extract(plan,'$.approvedBy') IS NULL))),
      ${ceiling('member_ceiling', true)}, ${gitColumns},
      host_id TEXT NOT NULL DEFAULT 'local' CHECK(host_id='local'),
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), ${times},
      UNIQUE(workstream_id, id)) STRICT;
    CREATE INDEX swarms_workstream ON swarms(workstream_id, created_at);
    CREATE INDEX swarms_coordinator ON swarms(coordinator_session_id) WHERE coordinator_session_id IS NOT NULL;

    CREATE TABLE workstream_agents(${SAFE_ID('id')} PRIMARY KEY,
      workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN (${list(AGENT_ROLES)})), title TEXT NOT NULL, ${flag('renamed_by_user', 0)},
      handle TEXT NOT NULL CHECK(length(handle) BETWEEN 1 AND 32 AND handle GLOB '[a-z]*' AND handle NOT GLOB '*[^a-z0-9-]*'),
      status TEXT NOT NULL CHECK(status IN (${list(AGENT_STATUSES)})),
      waiting_on TEXT CHECK(waiting_on IS NULL OR waiting_on IN (${list(AGENT_WAITING_ON)})),
      archived TEXT CHECK(archived IS NULL OR archived IN (${list(AGENT_ARCHIVE_STATES)})), archived_at INTEGER,
      cli_id TEXT NOT NULL CHECK(length(cli_id) > 0), model TEXT, effort TEXT,
      policy_cap TEXT CHECK(policy_cap IS NULL OR policy_cap IN (${list(POLICY_CAPS)})),
      ${flag('read_only')}, repo_id TEXT,
      workspace_mode TEXT NOT NULL CHECK(workspace_mode IN (${list(AGENT_WORKSPACE_MODES)})),
      cwd TEXT NOT NULL, worktree_path TEXT, branch TEXT, ${flag('owns_branch')}, base_commit TEXT,
      task_id TEXT, swarm_id TEXT, swarm_member_id TEXT, provider_session_id TEXT,
      ${flag('last_outcome_unknown', 0)}, last_outcome_unknown_at INTEGER, last_boundary_audit TEXT,
      outcome_inspection TEXT CHECK(outcome_inspection IS NULL OR (json_valid(outcome_inspection)
        AND json_type(outcome_inspection,'$.ackToken')='text')),
      mesh TEXT CHECK(mesh IS NULL OR (json_valid(mesh) AND json_extract(mesh,'$.state') IN (${list(SWARM_MEMBER_STATES)})
        AND json_extract(mesh,'$.roleKind') IN (${list(SWARM_MEMBER_ROLE_KINDS)}))),
      ${jsonOf('git_baseline', 'object', true)}, ${jsonOf('git_pending_action', 'object', true)}, integration_id TEXT,
      last_error TEXT, last_turn_text TEXT,
      turn_count INTEGER NOT NULL DEFAULT 0 CHECK(turn_count >= 0),
      pending_message_count INTEGER NOT NULL DEFAULT 0 CHECK(pending_message_count >= 0),
      host_id TEXT NOT NULL DEFAULT 'local', revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), ${times},
      UNIQUE(workstream_id, id),
      CHECK((archived IS NULL) = (archived_at IS NULL)),
      CHECK(role<>'orchestrator' OR archived IS NULL),
      CHECK(archived IS NOT 'computer-deleted' OR (status='idle' AND waiting_on IS NULL AND outcome_inspection IS NULL)),
      CHECK(role<>'swarm-member' OR swarm_id IS NOT NULL),
      CHECK(mesh IS NULL OR role='swarm-member'),
      CHECK(last_outcome_unknown=1 OR (outcome_inspection IS NULL AND last_outcome_unknown_at IS NULL)),
      CHECK(last_outcome_unknown=0 OR (status='idle' AND waiting_on IS NULL)),
      CHECK(outcome_inspection IS NULL OR role<>'orchestrator'),
      FOREIGN KEY(workstream_id, repo_id) REFERENCES workstream_repos(workstream_id, repo_id),
      FOREIGN KEY(workstream_id, swarm_id) REFERENCES swarms(workstream_id, id),
      FOREIGN KEY(workstream_id, task_id) REFERENCES tasks(workstream_id, task_id) DEFERRABLE INITIALLY DEFERRED) STRICT;
    CREATE UNIQUE INDEX agents_live_handle ON workstream_agents(workstream_id, handle) WHERE archived IS NOT 'computer-deleted';
    CREATE INDEX agents_workstream ON workstream_agents(workstream_id, created_at);
    CREATE INDEX agents_swarm ON workstream_agents(workstream_id, swarm_id) WHERE swarm_id IS NOT NULL;

    CREATE TABLE tasks(workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK(number >= 1), task_id TEXT NOT NULL CHECK(task_id = 'TASK-' || number),
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500), notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN (${list(TASK_STATUSES)})), stage TEXT,
      ${jsonOf('fields', 'object')},
      execution_mode TEXT NOT NULL CHECK(execution_mode IN (${list(TASK_EXECUTION_MODES)})),
      repo_id TEXT, assignee_agent_id TEXT, swarm_id TEXT,
      delivery_target TEXT NOT NULL CHECK(delivery_target IN (${list(TASK_DELIVERY_TARGETS)})),
      ${jsonOf('links', 'array')}, created_by_session_id TEXT,
      version INTEGER NOT NULL CHECK(version >= 1), ${times}, completed_at INTEGER, deleted_at INTEGER,
      PRIMARY KEY(workstream_id, number), UNIQUE(workstream_id, task_id),
      FOREIGN KEY(workstream_id, repo_id) REFERENCES workstream_repos(workstream_id, repo_id),
      FOREIGN KEY(workstream_id, assignee_agent_id) REFERENCES workstream_agents(workstream_id, id),
      FOREIGN KEY(workstream_id, swarm_id) REFERENCES swarms(workstream_id, id)) STRICT;
    CREATE INDEX tasks_open ON tasks(workstream_id, status, number) WHERE deleted_at IS NULL;
    CREATE INDEX tasks_assignee ON tasks(workstream_id, assignee_agent_id) WHERE assignee_agent_id IS NOT NULL;

    CREATE TABLE board_events(workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK(seq >= 1), kind TEXT NOT NULL CHECK(kind IN (${list(BOARD_EVENT_KINDS)})),
      task_id TEXT, swarm_id TEXT, swarm_seq INTEGER,
      channel TEXT NOT NULL CHECK(length(channel) > 0), from_actor TEXT NOT NULL CHECK(length(from_actor) > 0),
      ${jsonOf('to_actors', 'array', true)}, summary TEXT NOT NULL, ${jsonOf('refs', 'array')}, ${jsonOf('post', 'object', true)},
      created_at INTEGER NOT NULL CHECK(created_at >= 0),
      PRIMARY KEY(workstream_id, seq),
      CHECK((kind='swarm-post') = (swarm_seq IS NOT NULL)),
      CHECK(swarm_seq IS NULL OR swarm_id IS NOT NULL),
      CHECK(post IS NULL OR kind='swarm-post'),
      FOREIGN KEY(workstream_id, task_id) REFERENCES tasks(workstream_id, task_id),
      FOREIGN KEY(workstream_id, swarm_id) REFERENCES swarms(workstream_id, id)) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX board_swarm_seq ON board_events(swarm_id, swarm_seq) WHERE swarm_seq IS NOT NULL;
    CREATE INDEX board_task ON board_events(workstream_id, task_id, seq) WHERE task_id IS NOT NULL;

    CREATE TABLE ask_user_items(${SAFE_ID('id')} PRIMARY KEY,
      workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      asked_by_agent_id TEXT NOT NULL, task_id TEXT,
      status TEXT NOT NULL CHECK(status IN (${list(ASK_USER_STATUSES)})), superseded_by_id TEXT,
      questions TEXT NOT NULL CHECK(json_valid(questions) AND json_type(questions)='array' AND json_array_length(questions) BETWEEN 1 AND 4),
      ${jsonOf('answers', 'object', true)},
      created_at INTEGER NOT NULL CHECK(created_at >= 0), answered_at INTEGER,
      UNIQUE(workstream_id, id),
      CHECK((status='pending') = (answered_at IS NULL)),
      CHECK((status='superseded') = (superseded_by_id IS NOT NULL)),
      CHECK(answers IS NULL OR status='answered'),
      FOREIGN KEY(workstream_id, asked_by_agent_id) REFERENCES workstream_agents(workstream_id, id),
      FOREIGN KEY(workstream_id, task_id) REFERENCES tasks(workstream_id, task_id),
      FOREIGN KEY(workstream_id, superseded_by_id) REFERENCES ask_user_items(workstream_id, id) DEFERRABLE INITIALLY DEFERRED) STRICT;
    CREATE INDEX ask_user_status ON ask_user_items(workstream_id, status, created_at, id);
    CREATE INDEX ask_user_superseded ON ask_user_items(workstream_id, superseded_by_id) WHERE superseded_by_id IS NOT NULL;

    CREATE TABLE shared_space_docs(${SAFE_ID('id')} PRIMARY KEY,
      workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      path TEXT NOT NULL CHECK(length(path) BETWEEN 1 AND 512), path_key TEXT NOT NULL CHECK(path_key = lower(path)),
      mime TEXT NOT NULL CHECK(mime IN (${list(SHARED_DOC_MIMES)})),
      size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 0 AND ${SHARED_SPACE_MAX_DOC_BYTES}),
      version INTEGER NOT NULL CHECK(version >= 1), ${hex('sha256')},
      created_by TEXT NOT NULL, updated_by TEXT NOT NULL, ${times},
      UNIQUE(workstream_id, id), UNIQUE(workstream_id, path_key)) STRICT;

    CREATE TABLE shared_space_comments(${SAFE_ID('id')} PRIMARY KEY, workstream_id TEXT NOT NULL, doc_id TEXT NOT NULL,
      anchor_text TEXT CHECK(anchor_text IS NULL OR length(anchor_text) <= 500),
      author TEXT NOT NULL CHECK(length(author) > 0), body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 8000),
      status TEXT NOT NULL CHECK(status IN (${list(COMMENT_STATUSES)})),
      created_at INTEGER NOT NULL CHECK(created_at >= 0), resolved_at INTEGER,
      CHECK((status='resolved') = (resolved_at IS NOT NULL)),
      FOREIGN KEY(workstream_id, doc_id) REFERENCES shared_space_docs(workstream_id, id) ON DELETE CASCADE) STRICT;
    CREATE INDEX comments_doc ON shared_space_comments(workstream_id, doc_id, created_at);

    CREATE TABLE file_operations(${SAFE_ID('id')} PRIMARY KEY,
      workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('shared-doc-write')), doc_id TEXT NOT NULL,
      path TEXT NOT NULL, path_key TEXT NOT NULL CHECK(path_key = lower(path)),
      mime TEXT NOT NULL CHECK(mime IN (${list(SHARED_DOC_MIMES)})),
      size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 0 AND ${SHARED_SPACE_MAX_DOC_BYTES}),
      ${hex('before_sha', true)}, ${hex('after_sha')},
      base_version INTEGER NOT NULL CHECK(base_version >= 0), actor TEXT NOT NULL, staging TEXT NOT NULL,
      ${jsonOf('board', 'object', true)},
      state TEXT NOT NULL CHECK(state IN ('pending','conflict')), conflict_copy TEXT, disk_sha TEXT,
      created_at INTEGER NOT NULL CHECK(created_at >= 0), settled_at INTEGER,
      CHECK((base_version = 0) = (before_sha IS NULL)),
      CHECK((state='conflict') = (settled_at IS NOT NULL))) STRICT;
    CREATE UNIQUE INDEX file_operations_target ON file_operations(workstream_id, path_key) WHERE state='pending';
    CREATE INDEX file_operations_state ON file_operations(state, created_at);

    CREATE TABLE mutation_receipts(caller_scope TEXT NOT NULL CHECK(length(caller_scope) BETWEEN 1 AND 200),
      mutation_id TEXT NOT NULL CHECK(length(mutation_id) BETWEEN 1 AND 200),
      action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 200), args_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','completed','failed')), result TEXT CHECK(result IS NULL OR json_valid(result)),
      created_at INTEGER NOT NULL, settled_at INTEGER,
      CHECK((state='pending') = (result IS NULL)), CHECK((state='pending') = (settled_at IS NULL)),
      PRIMARY KEY(caller_scope, mutation_id)) STRICT, WITHOUT ROWID;
    CREATE INDEX receipts_age ON mutation_receipts(state, created_at);

    CREATE TABLE domain_revisions(domain TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision >= 1)) STRICT, WITHOUT ROWID;
  `);
  db.prepare(`INSERT INTO workstreams(id,title,is_default,status,created_at,updated_at) VALUES (?,?,1,'active',?,?)`)
    .run(DEFAULT_WORKSTREAM_ID, '未分类 Workstream', now, now);
  db.prepare('INSERT INTO workstream_app_meta VALUES (1,NULL,1,?)').run(now);
  createDeliveryTables(db);
}

export const ORCHESTRATION_TABLES = ['workstreams', 'workstream_app_meta', 'workstream_repos', 'swarms', 'workstream_agents',
  'tasks', 'board_events', 'ask_user_items', 'shared_space_docs', 'shared_space_comments', 'file_operations',
  'mutation_receipts', 'domain_revisions'];

/**
 * Schema v1 is unreleased; a test profile created by the P2 build keeps a placeholder `workstreams`
 * table and is refused as incompatible rather than altered in place.
 */
export function migrateRuntimeV2(db: DatabaseSync) {
  db.exec('PRAGMA defer_foreign_keys=ON');
  const tables = ['workstream_repos', 'swarms', 'workstream_agents'];
  const indexes = db.prepare(`SELECT sql FROM sqlite_schema WHERE type IN ('index','trigger') AND tbl_name IN
    ('workstream_repos','swarms','workstream_agents') AND sql IS NOT NULL`).all().map(row => String(row.sql));
  for (const table of tables) {
    const original = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.sql ?? '');
    if (!original) throw new StorageError('CORRUPT', `Missing runtime table: ${table}`);
    let replacement = original.replace(`CREATE TABLE ${table}(`, `CREATE TABLE ${table}_v2(`);
    if (table === 'workstream_repos') replacement = replacement
      .replace('default_branch TEXT NOT NULL CHECK(length(default_branch) BETWEEN 1 AND 200)',
        "default_branch TEXT, kind TEXT NOT NULL DEFAULT 'git' CHECK(kind IN ('git','folder')), git_state TEXT NOT NULL DEFAULT 'ready' CHECK(git_state IN ('ready','unborn','none'))")
      .replace('PRIMARY KEY(workstream_id, repo_id)', "CHECK((kind='folder' AND default_branch IS NULL) OR (kind='git' AND default_branch IS NOT NULL AND length(default_branch) BETWEEN 1 AND 200)), PRIMARY KEY(workstream_id, repo_id)");
    if (table === 'swarms') replacement = replacement
      .replace('target_branch TEXT NOT NULL,',
        "target_branch TEXT, workspace_kind TEXT NOT NULL DEFAULT 'git' CHECK(workspace_kind IN ('git','folder')),")
      .replace('UNIQUE(workstream_id, id)', "CHECK(workspace_kind='folder' OR (target_branch IS NOT NULL AND length(target_branch) BETWEEN 1 AND 200)), UNIQUE(workstream_id, id)");
    if (table === 'workstream_agents') replacement = replacement
      .replace("'worktree','inherit','none'", "'worktree','shared-folder','inherit','none'")
      .replace('last_boundary_audit TEXT,', "last_boundary_audit TEXT, last_snapshot_id TEXT CHECK(last_snapshot_id IS NULL OR (length(last_snapshot_id)=64 AND last_snapshot_id NOT GLOB '*[^0-9a-f]*')),");
    if (replacement === original) throw new StorageError('CORRUPT', `Could not migrate ${table}`);
    db.exec(replacement);
    const oldCols = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => String(row.name));
    const cols = oldCols.map(name => '"' + name.replaceAll('"', '""') + '"').join(',');
    db.exec(`INSERT INTO ${table}_v2(${cols}) SELECT ${cols} FROM ${table}`);
  }
  for (const table of [...tables].reverse()) db.exec(`DROP TABLE ${table}`);
  for (const table of tables) db.exec(`ALTER TABLE ${table}_v2 RENAME TO ${table}`);
  for (const sql of indexes) db.exec(sql);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new StorageError('CORRUPT', 'Runtime foreign key check failed');
}

export function verifyOrchestrationTables(db: DatabaseSync) {
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('workstreams')").all().map(row => row.name));
  for (const column of ['goal', 'provisional', 'orchestrator_agent_id', 'next_task_number', 'next_board_seq', 'revision']) {
    if (!columns.has(column)) throw new StorageError('INCOMPATIBLE', 'Pre-release runtime layout; create a new test profile');
  }
  const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  for (const table of ORCHESTRATION_TABLES) {
    if (!found.has(table)) throw new StorageError('CORRUPT', `Missing runtime table: ${table}`);
  }
  if (db.prepare("SELECT name FROM pragma_table_info('swarms') WHERE name IN ('nested','retired')").all().length !== 2) {
    throw new StorageError('INCOMPATIBLE', 'Pre-release runtime layout; create a new test profile');
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) {
    for (const [table, expected] of [['workstream_repos', ['kind', 'git_state']], ['swarms', ['workspace_kind']], ['workstream_agents', ['last_snapshot_id']]] as const) {
      const columns = new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => row.name));
      for (const column of expected) if (!columns.has(column)) throw new StorageError('CORRUPT', `Missing runtime column: ${table}.${column}`);
    }
  }
  if (!db.prepare('SELECT 1 FROM workstream_app_meta WHERE singleton=1').get()) throw new StorageError('CORRUPT', 'Workstream metadata missing');
  verifyDeliveryTables(db);
}

// ---------------------------------------------------------------------------------------------
// Records (UTC milliseconds; field names follow the domain types).

export interface Mutation { scope: string; id: string }
export interface RepoRecord {
  repoId: string; label: string; rootPath: string; kind: 'git' | 'folder'; gitState: 'ready' | 'unborn' | 'none'; defaultBranch: string | null; hostId: string; addedAt: number; removedAt: number | null;
}
export interface AutonomyRecord {
  isolateWritableTasks: boolean; memberCeiling: Json; autoTeamForComplexTasks: boolean; autoCleanupAfterPublish: boolean;
  enabledReadConnectors: string[]; idleDormancyMs: number; swarmMaxTurnsWarning: number;
}
export interface WorkstreamRecord {
  id: string; title: string; goal: string; status: typeof WORKSTREAM_STATUSES[number]; isDefault: boolean; provisional: boolean;
  position: number; repos: RepoRecord[]; primaryRepoId: string | null; orchestratorAgentId: string | null;
  orchestratorCwd: string | null; swarmSessionIds: string[]; autonomy: AutonomyRecord; nextTaskNumber: number; nextBoardSeq: number;
  hostId: string; gitDeliveryConfig: Json | null; gitDeliveryGoal: string | null; gitIntegration: Json | null;
  revision: number; createdAt: number; updatedAt: number; archivedAt: number | null;
}
export interface AgentRecord {
  id: string; workstreamId: string; role: typeof AGENT_ROLES[number]; title: string; renamedByUser: boolean; handle: string;
  status: typeof AGENT_STATUSES[number]; waitingOn: typeof AGENT_WAITING_ON[number] | null;
  archived: typeof AGENT_ARCHIVE_STATES[number] | null; archivedAt: number | null;
  cliId: string; model: string | null; effort: string | null; policyCap: string | null; readOnly: boolean; repoId: string | null;
  workspaceMode: typeof AGENT_WORKSPACE_MODES[number]; cwd: string; worktreePath: string | null; branch: string | null;
  ownsBranch: boolean; baseCommit: string | null; taskId: string | null; swarmSessionId: string | null; swarmMemberId: string | null;
  providerSessionId: string | null; lastOutcomeUnknown: boolean; lastOutcomeUnknownAt: number | null; lastBoundaryAudit: string | null; lastSnapshotId: string | null;
  outcomeInspection: Json | null; mesh: Json | null; gitBaseline: Json | null; gitPendingAction: Json | null; integrationId: string | null;
  lastError: string | null; lastTurnText: string | null; turnCount: number; pendingMessageCount: number; hostId: string;
  revision: number; createdAt: number; updatedAt: number;
}
export interface SwarmRecord {
  workspaceKind: 'git' | 'folder';
  id: string; workstreamId: string; mode: string; phase: string; title: string; objective: string; repoRootPath: string;
  targetBranch: string | null; channels: Json[]; peerWakeCounts: Record<string, number>;
  budget: { maxTurnsWarning: number; totalTurns: number; startedAt: number; warnedAt: number | null };
  nextSeq: number; coordinatorSessionId: string | null; coordinatorSeenSeq: number | null; plan: Json | null;
  memberCeiling: Json | null; gitDeliveryConfig: Json | null; gitDeliveryGoal: string | null; gitIntegration: Json | null;
  hostId: 'local'; revision: number; createdAt: number; updatedAt: number;
}
export interface TaskRecord {
  id: string; number: number; workstreamId: string; title: string; notes: string; status: typeof TASK_STATUSES[number];
  stage: string | null; fields: Record<string, string | number | boolean | null>; executionMode: string; repoId: string | null;
  assigneeAgentId: string | null; swarmSessionId: string | null; deliveryTarget: string; links: Json[];
  createdBySessionId: string | null; version: number; createdAt: number; updatedAt: number; completedAt: number | null;
  deletedAt: number | null;
}
export interface BoardEventRecord {
  seq: number; workstreamId: string; kind: typeof BOARD_EVENT_KINDS[number]; taskId: string | null; swarmSessionId: string | null;
  swarmSeq: number | null; channel: string; from: string; to: string[] | null; summary: string;
  refs: Array<{ type: string; value: string }>; post: Json | null; createdAt: number;
}
export interface AskUserRecord {
  id: string; workstreamId: string; askedByAgentId: string; taskId: string | null; status: typeof ASK_USER_STATUSES[number];
  supersededById: string | null; questions: Json[]; answers: Json | null; createdAt: number; answeredAt: number | null;
}
export interface SharedDocRecord {
  id: string; workstreamId: string; path: string; mime: string; sizeBytes: number; version: number; sha256: string;
  createdByAgentId: string; updatedByAgentId: string; createdAt: number; updatedAt: number;
}
export interface SharedCommentRecord {
  id: string; workstreamId: string; docId: string; docPath: string; anchorText: string | null; author: string; body: string;
  status: 'open' | 'resolved'; createdAt: number; resolvedAt: number | null;
}
export interface SharedWriteIntent {
  id: string; workstreamId: string; docId: string; path: string; mime: string; sizeBytes: number; before: string | null;
  after: string; baseVersion: number; actor: string; staging: string; state: 'pending' | 'conflict';
  conflictCopy: string | null; diskSha: string | null; createdAt: number; settledAt: number | null;
}

// ---------------------------------------------------------------------------------------------
// Inputs

export const OUTCOME_SNAPSHOT_KEYS = ['worktreeHead', 'dirtyHash', 'snapshotId', 'timelineSeq'] as const;
export type OutcomeSnapshot = Partial<Record<typeof OUTCOME_SNAPSHOT_KEYS[number], string | number | null>>;
export type OutcomeRefusal = 'not_unknown' | 'person_ack_required' | 'agent_deleted' | 'not_inspected' | 'ack_token_mismatch' | 'outcome_changed';

export interface RepoInput { repoId: string; label: string; rootPath: string; kind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none'; defaultBranch: string | null; hostId?: string; addedAt: number }
export interface AgentInput {
  id: string; role: string; title: string; renamedByUser?: boolean; handle: string; status?: string; waitingOn?: string | null;
  cliId: string; model?: string | null; effort?: string | null; policyCap?: string | null; readOnly: boolean; repoId?: string | null;
  workspaceMode: string; cwd: string; worktreePath?: string | null; branch?: string | null; ownsBranch?: boolean;
  baseCommit?: string | null; taskId?: string | null; swarmSessionId?: string | null; swarmMemberId?: string | null;
  providerSessionId?: string | null; lastBoundaryAudit?: string | null; lastSnapshotId?: string | null; mesh?: Json | null; gitBaseline?: Json | null;
  gitPendingAction?: Json | null; integrationId?: string | null; lastError?: string | null; lastTurnText?: string | null;
  turnCount?: number; pendingMessageCount?: number; hostId?: string;
}
export interface BoardInput {
  kind: string; taskId?: string | null; swarmSessionId?: string | null; channel?: string; from: string; to?: string[] | null;
  summary: string; refs?: Array<{ type: string; value: string }>; post?: Json | null;
}
export interface CreateWorkstreamInput {
  id: string; title: string; goal?: string; isDefault?: boolean; hostId?: string; repos?: RepoInput[]; primaryRepoId?: string | null;
  orchestratorCwd: string; orchestrator?: AgentInput | null; autonomy?: Partial<AutonomyRecord>;
  gitDeliveryConfig?: Json | null; gitDeliveryGoal?: string | null; at: number; board?: BoardInput | null; mutation?: Mutation | null;
}
export interface WorkstreamPatch {
  title?: string; goal?: string; status?: string; primaryRepoId?: string | null; orchestratorAgentId?: string | null;
  orchestratorCwd?: string; position?: number; hostId?: string; autonomy?: Partial<AutonomyRecord>;
  gitDeliveryConfig?: Json | null; gitDeliveryGoal?: string | null; gitIntegration?: Json | null;
}
export interface SwarmInput {
  workspaceKind?: 'git' | 'folder';
  id: string; workstreamId: string; mode: string; phase: string; title: string; objective: string; repoRootPath: string;
  targetBranch: string | null; channels?: Json[]; peerWakeCounts?: Record<string, number>;
  budget: { maxTurnsWarning: number; totalTurns?: number; startedAt: number; warnedAt?: number | null };
  coordinatorSessionId?: string | null; coordinatorSeenSeq?: number | null; plan?: Json | null; memberCeiling?: Json | null;
  gitDeliveryConfig?: Json | null; gitDeliveryGoal?: string | null; gitIntegration?: Json | null;
}
export type SwarmPatch = Partial<Omit<SwarmInput, 'id' | 'workstreamId' | 'budget'>> & {
  budget?: Partial<SwarmInput['budget']>;
};
export interface TaskInput {
  workstreamId: string; title: string; notes?: string; status?: string; stage?: string | null;
  fields?: Record<string, string | number | boolean | null>; executionMode?: string; repoId?: string | null;
  assigneeAgentId?: string | null; swarmSessionId?: string | null; deliveryTarget?: string; links?: Json[];
  createdBySessionId?: string | null; at: number; board?: BoardInput | null; mutation?: Mutation | null;
}
export type TaskPatch = Partial<Pick<TaskInput, 'title' | 'notes' | 'status' | 'stage' | 'fields' | 'executionMode' | 'repoId'
  | 'assigneeAgentId' | 'swarmSessionId' | 'deliveryTarget' | 'links'>> & { completedAt?: number | null };

const WORKSTREAM_PATCH_FIELDS = new Set(['title', 'goal', 'status', 'primaryRepoId', 'orchestratorAgentId', 'orchestratorCwd', 'position',
  'hostId', 'autonomy', 'gitDeliveryConfig', 'gitDeliveryGoal', 'gitIntegration']);

/** Fields a runtime may patch directly; outcome and archive state change only through their own commands. */
const AGENT_PATCH_COLUMNS = {
  title: 'title', renamedByUser: 'renamed_by_user', status: 'status', waitingOn: 'waiting_on', cliId: 'cli_id', model: 'model',
  effort: 'effort', policyCap: 'policy_cap', readOnly: 'read_only', repoId: 'repo_id', workspaceMode: 'workspace_mode',
  cwd: 'cwd', worktreePath: 'worktree_path', branch: 'branch', ownsBranch: 'owns_branch', baseCommit: 'base_commit',
  taskId: 'task_id', swarmMemberId: 'swarm_member_id', providerSessionId: 'provider_session_id',
  lastBoundaryAudit: 'last_boundary_audit', lastSnapshotId: 'last_snapshot_id', mesh: 'mesh', gitBaseline: 'git_baseline', gitPendingAction: 'git_pending_action',
  integrationId: 'integration_id', lastError: 'last_error', lastTurnText: 'last_turn_text', turnCount: 'turn_count',
  pendingMessageCount: 'pending_message_count',
} as const;
export type AgentPatch = Partial<Pick<AgentInput, keyof typeof AGENT_PATCH_COLUMNS>>;
const JSON_COLUMNS = new Set(['mesh', 'git_baseline', 'git_pending_action', 'plan', 'member_ceiling', 'git_delivery_config',
  'git_integration', 'channels', 'peer_wake_counts', 'fields', 'links', 'read_connectors']);
const BOOL_COLUMNS = new Set(['renamed_by_user', 'read_only', 'owns_branch', 'isolate_writable_tasks', 'auto_team', 'auto_cleanup']);

// ---------------------------------------------------------------------------------------------

const parse = <T>(text: unknown): T => JSON.parse(String(text));
const parseOrNull = <T>(text: unknown): T | null => (text === null || text === undefined ? null : parse<T>(text));
const num = (value: unknown) => Number(value);
const numOrNull = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
function invalid(message: string): never { throw new StorageError('CONSTRAINT', message); }
function missing(message: string): never { throw new StorageError('MISSING', message); }
function conflict(message: string): never { throw new StorageError('CONFLICT', message); }

function time(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`Invalid ${name}`);
  return value;
}
function text(value: unknown, name: string, max = 100_000): string {
  if (typeof value !== 'string' || !value || value.length > max) invalid(`Invalid ${name}`);
  return value;
}
const optText = (value: unknown, name: string, max = 100_000) => (value === null || value === undefined ? null : text(value, name, max));
const toDb = (column: string, value: unknown) => {
  if (value === undefined || value === null) return null;
  if (JSON_COLUMNS.has(column)) return JSON.stringify(value);
  if (BOOL_COLUMNS.has(column)) return value ? 1 : 0;
  if (typeof value === 'number' && !Number.isSafeInteger(value)) invalid(`Invalid ${column}`);
  return value as string | number;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(k => (value as Json)[k] !== undefined).sort()
      .map(k => `${JSON.stringify(k)}:${canonical((value as Json)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

export function orchestrationRepository(db: DatabaseSync) {
  const cache = new Map<string, StatementSync>();
  const sql = (query: string) => {
    let stmt = cache.get(query);
    if (!stmt) cache.set(query, stmt = db.prepare(query));
    return stmt;
  };

  /** The revision a no-op command reports; nothing is bumped when nothing changed. */
  function current(workstreamId: string | null): number {
    return num(sql('SELECT revision FROM domain_revisions WHERE domain=?').get(workstreamId === null ? 'workstreams' : `ws:${workstreamId}`)?.revision ?? 0);
  }

  function bump(workstreamId: string | null, listLevel = false): number {
    const next = (domain: string) => num(sql(`INSERT INTO domain_revisions VALUES (?,1) ON CONFLICT(domain)
      DO UPDATE SET revision=revision+1 RETURNING revision`).get(domain)!.revision);
    const global = listLevel || workstreamId === null ? next('workstreams') : 0;
    return workstreamId === null ? global : next(`ws:${workstreamId}`);
  }

  /**
   * One domain command: receipt lookup, body and receipt insert commit together. A retry that reuses
   * `mutation` with the same normalized arguments returns the stored result; different arguments are refused.
   * `at` is the time the caller first produced the intent and is excluded from the digest.
   */
  function command<T extends object>(action: string, input: { mutation?: Mutation | null; at?: number }, body: () => T): T & { replayed?: true } {
    // Only commitRuntime composes these private command bodies under a single outer transaction.
    if (composing) return body();
    return immediate(db, () => {
      const mutation = input.mutation ?? null;
      let digest = '';
      if (mutation) {
        text(mutation.scope, 'mutation scope', 200);
        text(mutation.id, 'mutation id', 200);
        const { mutation: _m, at: _at, ...args } = input as Json;
        digest = createHash('sha256').update(canonical(args)).digest('hex');
        const prior = sql('SELECT action,args_digest,state,result FROM mutation_receipts WHERE caller_scope=? AND mutation_id=?')
          .get(mutation.scope, mutation.id);
        if (prior) {
          if (prior.action !== action || prior.args_digest !== digest) conflict('Mutation ID reused with different arguments');
          if (prior.state !== 'completed') conflict('Mutation outcome is unknown or failed; it is never re-executed');
          return { ...parse<T>(prior.result), replayed: true as const };
        }
      }
      const result = body();
      if (mutation) {
        const at = input.at ?? Date.now();
        sql(`INSERT INTO mutation_receipts(caller_scope,mutation_id,action,args_digest,state,result,created_at,settled_at)
          VALUES (?,?,?,?,'completed',?,?,?)`).run(mutation.scope, mutation.id, action, digest, JSON.stringify(result), at, at);
      }
      return result;
    });
  }

  // Readers -------------------------------------------------------------------------------------

  function repoRow(row: Json): RepoRecord {
    return { repoId: String(row.repo_id), label: String(row.label), rootPath: String(row.root_path),
      kind: row.kind as RepoRecord['kind'], gitState: row.git_state as RepoRecord['gitState'], defaultBranch: str(row.default_branch), hostId: String(row.host_id), addedAt: num(row.added_at), removedAt: numOrNull(row.removed_at) };
  }
  function workstreamRow(row: Json, includeRemovedRepos = false): WorkstreamRecord {
    const id = String(row.id);
    return {
      id, title: String(row.title), goal: String(row.goal), status: row.status as WorkstreamRecord['status'],
      isDefault: row.is_default === 1, provisional: row.provisional === 1, position: num(row.position),
      repos: sql(`SELECT * FROM workstream_repos WHERE workstream_id=? AND (? OR removed_at IS NULL) ORDER BY position, added_at`)
        .all(id, includeRemovedRepos ? 1 : 0).map(repoRow),
      primaryRepoId: str(row.primary_repo_id), orchestratorAgentId: str(row.orchestrator_agent_id), orchestratorCwd: str(row.orchestrator_cwd),
      swarmSessionIds: sql('SELECT id FROM swarms WHERE workstream_id=? AND nested=1 AND retired=0 ORDER BY created_at, id').all(id).map(r => String(r.id)),
      autonomy: {
        isolateWritableTasks: row.isolate_writable_tasks === 1, memberCeiling: parse<Json>(row.member_ceiling),
        autoTeamForComplexTasks: row.auto_team === 1, autoCleanupAfterPublish: row.auto_cleanup === 1,
        enabledReadConnectors: parse<string[]>(row.read_connectors), idleDormancyMs: num(row.idle_dormancy_ms),
        swarmMaxTurnsWarning: num(row.swarm_max_turns_warning),
      },
      nextTaskNumber: num(row.next_task_number), nextBoardSeq: num(row.next_board_seq), hostId: String(row.host_id),
      gitDeliveryConfig: parseOrNull<Json>(row.git_delivery_config), gitDeliveryGoal: str(row.git_delivery_goal),
      gitIntegration: parseOrNull<Json>(row.git_integration), revision: num(row.revision),
      createdAt: num(row.created_at), updatedAt: num(row.updated_at), archivedAt: numOrNull(row.archived_at),
    };
  }
  function agentRow(row: Json): AgentRecord {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), role: row.role as AgentRecord['role'], title: String(row.title),
      renamedByUser: row.renamed_by_user === 1, handle: String(row.handle), status: row.status as AgentRecord['status'],
      waitingOn: str(row.waiting_on) as AgentRecord['waitingOn'], archived: str(row.archived) as AgentRecord['archived'],
      archivedAt: numOrNull(row.archived_at), cliId: String(row.cli_id), model: str(row.model), effort: str(row.effort),
      policyCap: str(row.policy_cap), readOnly: row.read_only === 1, repoId: str(row.repo_id),
      workspaceMode: row.workspace_mode as AgentRecord['workspaceMode'], cwd: String(row.cwd), worktreePath: str(row.worktree_path),
      branch: str(row.branch), ownsBranch: row.owns_branch === 1, baseCommit: str(row.base_commit), taskId: str(row.task_id),
      swarmSessionId: str(row.swarm_id), swarmMemberId: str(row.swarm_member_id), providerSessionId: str(row.provider_session_id),
      lastOutcomeUnknown: row.last_outcome_unknown === 1, lastOutcomeUnknownAt: numOrNull(row.last_outcome_unknown_at),
      lastBoundaryAudit: str(row.last_boundary_audit), lastSnapshotId: str(row.last_snapshot_id), outcomeInspection: parseOrNull<Json>(row.outcome_inspection),
      mesh: parseOrNull<Json>(row.mesh), gitBaseline: parseOrNull<Json>(row.git_baseline),
      gitPendingAction: parseOrNull<Json>(row.git_pending_action), integrationId: str(row.integration_id),
      lastError: str(row.last_error), lastTurnText: str(row.last_turn_text), turnCount: num(row.turn_count),
      pendingMessageCount: num(row.pending_message_count), hostId: String(row.host_id), revision: num(row.revision),
      createdAt: num(row.created_at), updatedAt: num(row.updated_at),
    };
  }
  function swarmRow(row: Json): SwarmRecord {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), mode: String(row.mode), phase: String(row.phase),
      title: String(row.title), objective: String(row.objective), repoRootPath: String(row.repo_root_path),
      workspaceKind: row.workspace_kind as SwarmRecord['workspaceKind'], targetBranch: str(row.target_branch), channels: parse<Json[]>(row.channels),
      peerWakeCounts: parse<Record<string, number>>(row.peer_wake_counts),
      budget: { maxTurnsWarning: num(row.budget_max_turns_warning), totalTurns: num(row.budget_total_turns),
        startedAt: num(row.budget_started_at), warnedAt: numOrNull(row.budget_warned_at) },
      nextSeq: num(row.next_seq), coordinatorSessionId: str(row.coordinator_session_id),
      coordinatorSeenSeq: numOrNull(row.coordinator_seen_seq), plan: parseOrNull<Json>(row.plan),
      memberCeiling: parseOrNull<Json>(row.member_ceiling), gitDeliveryConfig: parseOrNull<Json>(row.git_delivery_config),
      gitDeliveryGoal: str(row.git_delivery_goal), gitIntegration: parseOrNull<Json>(row.git_integration), hostId: 'local',
      revision: num(row.revision), createdAt: num(row.created_at), updatedAt: num(row.updated_at),
    };
  }
  function taskRow(row: Json): TaskRecord {
    return {
      id: String(row.task_id), number: num(row.number), workstreamId: String(row.workstream_id), title: String(row.title),
      notes: String(row.notes), status: row.status as TaskRecord['status'], stage: str(row.stage), fields: parse(row.fields),
      executionMode: String(row.execution_mode), repoId: str(row.repo_id), assigneeAgentId: str(row.assignee_agent_id),
      swarmSessionId: str(row.swarm_id), deliveryTarget: String(row.delivery_target), links: parse<Json[]>(row.links),
      createdBySessionId: str(row.created_by_session_id), version: num(row.version), createdAt: num(row.created_at),
      updatedAt: num(row.updated_at), completedAt: numOrNull(row.completed_at), deletedAt: numOrNull(row.deleted_at),
    };
  }
  function boardRow(row: Json): BoardEventRecord {
    return {
      seq: num(row.seq), workstreamId: String(row.workstream_id), kind: row.kind as BoardEventRecord['kind'], taskId: str(row.task_id),
      swarmSessionId: str(row.swarm_id), swarmSeq: numOrNull(row.swarm_seq), channel: String(row.channel), from: String(row.from_actor),
      to: parseOrNull<string[]>(row.to_actors), summary: String(row.summary), refs: parse(row.refs), post: parseOrNull<Json>(row.post),
      createdAt: num(row.created_at),
    };
  }
  function askRow(row: Json): AskUserRecord {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), askedByAgentId: String(row.asked_by_agent_id), taskId: str(row.task_id),
      status: row.status as AskUserRecord['status'], supersededById: str(row.superseded_by_id), questions: parse<Json[]>(row.questions),
      answers: parseOrNull<Json>(row.answers), createdAt: num(row.created_at), answeredAt: numOrNull(row.answered_at),
    };
  }
  function docRow(row: Json): SharedDocRecord {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), path: String(row.path), mime: String(row.mime),
      sizeBytes: num(row.size_bytes), version: num(row.version), sha256: String(row.sha256), createdByAgentId: String(row.created_by),
      updatedByAgentId: String(row.updated_by), createdAt: num(row.created_at), updatedAt: num(row.updated_at),
    };
  }
  function commentRow(row: Json): SharedCommentRecord {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), docId: String(row.doc_id), docPath: String(row.doc_path),
      anchorText: str(row.anchor_text), author: String(row.author), body: String(row.body), status: row.status as 'open' | 'resolved',
      createdAt: num(row.created_at), resolvedAt: numOrNull(row.resolved_at),
    };
  }
  function intentRow(row: Json): SharedWriteIntent {
    return {
      id: String(row.id), workstreamId: String(row.workstream_id), docId: String(row.doc_id), path: String(row.path),
      mime: String(row.mime), sizeBytes: num(row.size_bytes), before: str(row.before_sha), after: String(row.after_sha),
      baseVersion: num(row.base_version), actor: String(row.actor), staging: String(row.staging), state: row.state as 'pending' | 'conflict',
      conflictCopy: str(row.conflict_copy), diskSha: str(row.disk_sha), createdAt: num(row.created_at), settledAt: numOrNull(row.settled_at),
    };
  }

  const loadWorkstream = (id: string) => sql('SELECT * FROM workstreams WHERE id=?').get(id);
  function requireWorkstream(id: string, writable = true) {
    const row = loadWorkstream(id);
    if (!row) missing(`Workstream not found: ${id}`);
    if (writable && row.provisional === 1) conflict(`Workstream ${id} is a session owner placeholder; create it first`);
    return row;
  }
  const loadAgent = (workstreamId: string, id: string) => sql('SELECT * FROM workstream_agents WHERE workstream_id=? AND id=?').get(workstreamId, id);
  function requireAgent(workstreamId: string, id: string) {
    const row = loadAgent(workstreamId, id);
    if (!row) missing(`Agent not found: ${id}`);
    return row;
  }
  const loadTask = (workstreamId: string, taskId: string) => sql('SELECT * FROM tasks WHERE workstream_id=? AND task_id=?').get(workstreamId, taskId);
  const touch = (workstreamId: string, at: number) =>
    sql('UPDATE workstreams SET updated_at=MAX(updated_at,?) WHERE id=?').run(at, workstreamId);

  function appMeta() {
    const meta = sql('SELECT * FROM workstream_app_meta WHERE singleton=1').get()!;
    return {
      activeWorkstreamId: str(meta.active_workstream_id), metaRevision: num(meta.revision),
      defaultWorkstreamId: str(sql('SELECT id FROM workstreams WHERE is_default=1').get()?.id),
      workstreamIds: sql('SELECT id FROM workstreams WHERE provisional=0 ORDER BY position, created_at, id').all().map(r => String(r.id)),
    };
  }
  function sharedComment(id: string): SharedCommentRecord | null {
    const row = sql(`SELECT c.*, d.path AS doc_path FROM shared_space_comments c JOIN shared_space_docs d ON d.id=c.doc_id WHERE c.id=?`).get(id);
    return row ? commentRow(row) : null;
  }

  // Writers -------------------------------------------------------------------------------------

  function insertRepo(workstreamId: string, repo: RepoInput, position: number) {
    const rootPath = text(repo.rootPath, 'rootPath', 4096);
    sql(`INSERT INTO workstream_repos(workstream_id,repo_id,label,root_path,root_key,default_branch,kind,git_state,host_id,position,added_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(workstreamId, text(repo.repoId, 'repoId', 128), text(repo.label, 'label', 200), rootPath,
      CASE_INSENSITIVE_PATHS ? rootPath.toLowerCase() : rootPath, repo.kind === 'folder' ? null : text(repo.defaultBranch, 'defaultBranch', 200),
      repo.kind ?? 'git', repo.gitState ?? 'ready', repo.hostId ?? 'local', position, time(repo.addedAt, 'addedAt'));
  }

  function insertAgent(workstreamId: string, a: AgentInput, at: number) {
    checkBoundRepo(workstreamId, a.repoId ?? null);
    const columns: Record<string, unknown> = {
      id: text(a.id, 'agent id', 128), workstream_id: workstreamId, role: a.role, title: a.title, renamed_by_user: a.renamedByUser ?? false,
      handle: a.handle, status: a.status ?? 'idle', waiting_on: a.waitingOn ?? null, cli_id: a.cliId, model: a.model ?? null,
      effort: a.effort ?? null, policy_cap: a.policyCap ?? null, read_only: a.readOnly, repo_id: a.repoId ?? null,
      workspace_mode: a.workspaceMode, cwd: a.cwd, worktree_path: a.worktreePath ?? null, branch: a.branch ?? null,
      owns_branch: a.ownsBranch ?? false, base_commit: a.baseCommit ?? null, task_id: a.taskId ?? null, swarm_id: a.swarmSessionId ?? null,
      swarm_member_id: a.swarmMemberId ?? null, provider_session_id: a.providerSessionId ?? null,
      last_boundary_audit: a.lastBoundaryAudit ?? null, last_snapshot_id: a.lastSnapshotId ?? null, mesh: a.mesh ?? null, git_baseline: a.gitBaseline ?? null,
      git_pending_action: a.gitPendingAction ?? null, integration_id: a.integrationId ?? null, last_error: a.lastError ?? null,
      last_turn_text: a.lastTurnText ?? null, turn_count: a.turnCount ?? 0, pending_message_count: a.pendingMessageCount ?? 0,
      host_id: a.hostId ?? 'local', created_at: at, updated_at: at,
    };
    const names = Object.keys(columns);
    sql(`INSERT INTO workstream_agents(${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
      .run(...names.map(n => toDb(n, columns[n])));
  }

  function appendBoard(workstreamId: string, input: BoardInput, at: number): BoardEventRecord {
    const allocated = sql('UPDATE workstreams SET next_board_seq=next_board_seq+1 WHERE id=? RETURNING next_board_seq-1 AS seq').get(workstreamId);
    if (!allocated) missing(`Workstream not found: ${workstreamId}`);
    const swarmId = input.swarmSessionId ?? null;
    let swarmSeq: number | null = null;
    if (input.kind === 'swarm-post') {
      if (!swarmId) invalid('A swarm-post needs its Swarm');
      const next = sql('UPDATE swarms SET next_seq=next_seq+1, updated_at=MAX(updated_at,?) WHERE id=? AND workstream_id=? RETURNING next_seq-1 AS seq')
        .get(at, swarmId, workstreamId);
      if (!next) invalid(`Swarm ${swarmId} does not belong to Workstream ${workstreamId}`);
      swarmSeq = num(next.seq);
    }
    for (const ref of input.refs ?? []) {
      if (!(BOARD_REF_TYPES as readonly string[]).includes(ref?.type) || typeof ref.value !== 'string') invalid('Invalid board ref');
    }
    sql(`INSERT INTO board_events(workstream_id,seq,kind,task_id,swarm_id,swarm_seq,channel,from_actor,to_actors,summary,refs,post,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(workstreamId, num(allocated.seq), input.kind, input.taskId ?? null, swarmId, swarmSeq,
      input.channel ?? 'workstream', input.from, input.to ? JSON.stringify(input.to) : null, String(input.summary ?? ''),
      JSON.stringify(input.refs ?? []), input.post ? JSON.stringify(input.post) : null, at);
    touch(workstreamId, at);
    return boardRow(sql('SELECT * FROM board_events WHERE workstream_id=? AND seq=?').get(workstreamId, num(allocated.seq))!);
  }

  /** JSON columns SQLite cannot check element by element. */
  function checkTaskJson(links: unknown, fields: unknown) {
    if (links !== undefined && links !== null) {
      if (!Array.isArray(links) || links.some(link => !link || typeof link !== 'object' || !(TASK_LINK_KINDS as readonly string[]).includes((link as Json).kind as string))) {
        invalid('Invalid task link');
      }
    }
    if (fields !== undefined && fields !== null) {
      if (typeof fields !== 'object' || Array.isArray(fields) || Object.values(fields).some(v => v !== null && typeof v === 'object')) invalid('Invalid task fields');
    }
  }

  function checkOrchestrator(workstreamId: string, agentId: string | null) {
    if (agentId === null) return;
    const agent = loadAgent(workstreamId, agentId);
    if (!agent) invalid(`Orchestrator ${agentId} does not belong to Workstream ${workstreamId}`);
    if (agent.role !== 'orchestrator') invalid(`Agent ${agentId} is not an orchestrator`);
  }
  /** Agents and tasks may only take a repo that is still bound (an unbound id stays on older records). */
  function checkBoundRepo(workstreamId: string, repoId: string | null) {
    if (repoId === null) return;
    const repo = sql('SELECT removed_at FROM workstream_repos WHERE workstream_id=? AND repo_id=?').get(workstreamId, repoId);
    if (!repo || repo.removed_at !== null) invalid(`Repo not bound: ${repoId}`);
  }
  function checkPrimary(workstreamId: string, repoId: string | null) {
    if (repoId === null) return;
    const repo = sql('SELECT removed_at FROM workstream_repos WHERE workstream_id=? AND repo_id=?').get(workstreamId, repoId);
    if (!repo || repo.removed_at !== null) invalid(`primaryRepoId is not bound: ${repoId}`);
  }

  const AUTONOMY_COLUMNS = {
    isolateWritableTasks: 'isolate_writable_tasks', memberCeiling: 'member_ceiling', autoTeamForComplexTasks: 'auto_team',
    autoCleanupAfterPublish: 'auto_cleanup', enabledReadConnectors: 'read_connectors', idleDormancyMs: 'idle_dormancy_ms',
    swarmMaxTurnsWarning: 'swarm_max_turns_warning',
  } as const;
  function autonomyAssignments(autonomy: Partial<AutonomyRecord> | undefined) {
    const out: Array<[string, unknown]> = [];
    for (const key of Object.keys(autonomy ?? {})) {
      if (!Object.hasOwn(AUTONOMY_COLUMNS, key)) invalid(`Autonomy field ${key} cannot be set`);
    }
    for (const [key, column] of Object.entries(AUTONOMY_COLUMNS)) {
      const value = autonomy?.[key as keyof AutonomyRecord];
      if (value !== undefined) out.push([column, value]);
    }
    return out;
  }

  function updateRow(table: string, where: string, whereArgs: unknown[], assignments: Array<[string, unknown]>) {
    if (!assignments.length) return;
    sql(`UPDATE ${table} SET ${assignments.map(([c]) => `${c}=?`).join(',')} WHERE ${where}`)
      .run(...assignments.map(([c, v]) => toDb(c, v)), ...(whereArgs as Array<string | number>));
  }

  let composing = false;
  const api = {
    updateRepo(input: { relocation?: {from:string;to:string}; workstreamId: string; repoId: string; label: string; defaultBranch: string | null; kind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none'; at: number }) {
      return command('updateRepo', input, () => {
        checkBoundRepo(input.workstreamId, input.repoId);
        if(input.relocation){
          const {from,to}=input.relocation;
          const root=text(to,'rootPath',4096);
          if(!sql('UPDATE workstream_repos SET root_path=?,root_key=? WHERE workstream_id=? AND repo_id=? AND root_path=? AND removed_at IS NULL')
            .run(root,CASE_INSENSITIVE_PATHS?root.toLowerCase():root,input.workstreamId,input.repoId,from).changes)conflict('Workspace binding changed');
          sql('UPDATE workstreams SET orchestrator_cwd=? WHERE id=? AND orchestrator_cwd=?').run(root,input.workstreamId,from);
          sql("UPDATE workstream_agents SET cwd=? WHERE workstream_id=? AND role='orchestrator' AND cwd=?").run(root,input.workstreamId,from);
        }
        sql('UPDATE workstream_repos SET label=?,default_branch=?,kind=COALESCE(?,kind),git_state=COALESCE(?,git_state) WHERE workstream_id=? AND repo_id=?')
          .run(text(input.label, 'label', 200), input.defaultBranch === null ? null : text(input.defaultBranch, 'defaultBranch', 200), input.kind ?? null, input.gitState ?? null, input.workstreamId, input.repoId);
        touch(input.workstreamId, input.at);
        return { revision: bump(input.workstreamId, true) };
      });
    },
    discardUnstartedAgent(input: { workstreamId: string; agentId: string; at: number }) {
      return command('discardUnstartedAgent', input, () => {
        if (!sql(`DELETE FROM workstream_agents WHERE workstream_id=? AND id=? AND role<>'orchestrator'
          AND provider_session_id IS NULL AND turn_count=0 AND last_outcome_unknown=0`).run(input.workstreamId, input.agentId).changes) conflict('Cannot discard agent');
        sql('DELETE FROM system_wakes WHERE queue_key=?').run(`task-agent:${input.agentId}`);
        return { revision: bump(input.workstreamId) };
      });
    },
    setSwarmBinding(input: { workstreamId: string; swarmId: string; binding: 'plain' | 'nested' | 'retired'; at: number }) {
      return command('setSwarmBinding', input, () => {
        if (!sql('UPDATE swarms SET nested=?,retired=? WHERE workstream_id=? AND id=? AND retired=0')
          .run(Number(input.binding === 'nested'), Number(input.binding === 'retired'), input.workstreamId, input.swarmId).changes) conflict('Invalid Swarm owner');
        return { revision: bump(input.workstreamId, true) };
      });
    },
    swarmTail({ workstreamId, swarmId, limit }: { workstreamId: string; swarmId: string; limit: number }) {
      return sql(`SELECT * FROM board_events WHERE workstream_id=? AND swarm_id=? AND swarm_seq IS NOT NULL ORDER BY swarm_seq DESC LIMIT ?`)
        .all(workstreamId, swarmId, Math.min(2000, Math.max(1, limit))).map(boardRow).reverse();
    },
    recoverRuntime({ at }: { at: number }) {
      return immediate(db, () => {
        const rows = sql(`SELECT * FROM workstream_agents WHERE status<>'idle' OR waiting_on IS NOT NULL OR pending_message_count<>0
          OR outcome_inspection IS NOT NULL OR json_extract(mesh,'$.state') IN ('working','waiting')`).all();
        for (const row of rows) {
          const a = agentRow(row);
          const crashed = a.status === 'running' || a.mesh?.state === 'working';
          if (a.mesh && (a.mesh.state === 'working' || a.mesh.state === 'waiting')) a.mesh.state = 'stopped';
          const pending = num(sql(`SELECT count(*) AS n FROM system_wakes WHERE queue_key=? AND state='queued' AND kind='agent-message'`)
            .get(`task-agent:${a.id}`)!.n);
          const status = pending && !a.archived && !crashed && !a.lastOutcomeUnknown ? 'pending' : 'idle';
          sql(`UPDATE workstream_agents SET status=?,waiting_on=NULL,pending_message_count=?,outcome_inspection=NULL,
            mesh=?,last_outcome_unknown=?,last_outcome_unknown_at=?,last_error=?,revision=revision+1,updated_at=MAX(updated_at,?) WHERE id=?`)
            .run(status, pending, toDb('mesh', a.mesh), Number(crashed || a.lastOutcomeUnknown), crashed ? at : a.lastOutcomeUnknownAt,
              crashed ? '应用在本轮进行中退出，结果未知；请先核对改动再决定续做。' : a.lastError, at, a.id);
          const standalone = a.role === 'task-agent' || a.role === 'listener';
          const to = standalone ? [a.handle, 'orchestrator'] : [a.handle];
          // Older builds kept only the count. Never reconstruct a prompt from a truncated board excerpt.
          const missing = standalone && a.pendingMessageCount > pending
            ? `有 ${a.pendingMessageCount - pending} 条排队消息缺少正文，无法恢复。请核对看板和时间线后决定是否补发。` : '';
          if (crashed || missing) {
            const summary = `@${a.handle} ${crashed ? '在应用退出时仍在执行，本轮结果未知，需核对改动后才能续做。' : ''}${missing}`;
            appendBoard(a.workstreamId, { kind: 'agent-outcome', from: 'host', to, taskId: a.taskId,
              swarmSessionId: a.swarmSessionId, summary }, at);
            if (crashed && !a.lastOutcomeUnknown) recordAgentRecovery(sql, row, at, `[exited] ${summary} 请先 InspectAgentOutcome，取得 ackToken 后再续做。`);
            else if (missing) recordAgentRecovery(sql, row, at, summary);
          }
          bump(a.workstreamId);
        }
        return rows.length;
      });
    },
    // Workstreams ---------------------------------------------------------------------------------
    createWorkstream(input: CreateWorkstreamInput) {
      return command('createWorkstream', input, () => {
        const at = time(input.at, 'at');
        const id = text(input.id, 'workstream id', 128);
        const existing = loadWorkstream(id);
        if (existing && existing.provisional !== 1) conflict(`Workstream already exists: ${id}`);
        if (existing && input.isDefault) invalid('A session owner placeholder cannot become the default Workstream');
        const position = num(sql('SELECT COALESCE(MAX(position),-1)+1 AS n FROM workstreams').get()!.n);
        const values: Array<[string, unknown]> = [
          ['title', text(input.title, 'title', 200)], ['goal', input.goal ?? ''], ['status', 'active'],
          ['host_id', input.hostId ?? 'local'], ['orchestrator_cwd', text(input.orchestratorCwd, 'orchestratorCwd', 4096)],
          ['git_delivery_config', input.gitDeliveryConfig ?? null], ['git_delivery_goal', input.gitDeliveryGoal ?? null],
          ['provisional', 0], ['updated_at', at], ...autonomyAssignments(input.autonomy),
        ];
        if (existing) {
          // A placeholder created by P2 for session ownership becomes the real Workstream, keeping its id.
          updateRow('workstreams', 'id=?', [id], [...values, ['position', position], ['created_at', at]]);
        } else {
          const all: Array<[string, unknown]> = [['id', id], ['is_default', input.isDefault ? 1 : 0], ['position', position], ['created_at', at], ...values];
          sql(`INSERT INTO workstreams(${all.map(([c]) => c).join(',')}) VALUES (${all.map(() => '?').join(',')})`)
            .run(...all.map(([c, v]) => toDb(c, v)));
        }
        (input.repos ?? []).forEach((repo, i) => insertRepo(id, repo, i));
        const primary = input.primaryRepoId === undefined ? input.repos?.[0]?.repoId ?? null : input.primaryRepoId;
        checkPrimary(id, primary);
        let orchestrator: string | null = null;
        if (input.orchestrator) {
          if (input.orchestrator.role !== 'orchestrator') invalid('The resident agent must be an orchestrator');
          insertAgent(id, input.orchestrator, at);
          orchestrator = input.orchestrator.id;
        }
        updateRow('workstreams', 'id=?', [id], [['primary_repo_id', primary], ['orchestrator_agent_id', orchestrator]]);
        const board = input.board ? appendBoard(id, input.board, at) : null;
        const revision = bump(id, true);
        return { workstream: workstreamRow(loadWorkstream(id)!), board, revision };
      });
    },

    updateWorkstream(input: { id: string; expectedRevision: number; patch: WorkstreamPatch; at: number; board?: BoardInput | null; mutation?: Mutation | null }) {
      return command('updateWorkstream', input, () => {
        const at = time(input.at, 'at');
        const row = requireWorkstream(input.id);
        if (num(row.revision) !== input.expectedRevision) conflict(`Workstream ${input.id} changed (revision ${row.revision})`);
        const p = input.patch ?? {};
        for (const key of Object.keys(p)) {
          if (!WORKSTREAM_PATCH_FIELDS.has(key)) invalid(`Field ${key} cannot be patched`);
        }
        const assignments: Array<[string, unknown]> = [];
        if (p.title !== undefined) assignments.push(['title', text(p.title, 'title', 200)]);
        if (p.goal !== undefined) assignments.push(['goal', p.goal]);
        if (p.status !== undefined) {
          assignments.push(['status', p.status]);
          if (p.status !== row.status) assignments.push(['archived_at', p.status === 'archived' ? at : null]);
        }
        if (p.primaryRepoId !== undefined) { checkPrimary(input.id, p.primaryRepoId); assignments.push(['primary_repo_id', p.primaryRepoId]); }
        if (p.orchestratorAgentId !== undefined) {
          checkOrchestrator(input.id, p.orchestratorAgentId);
          assignments.push(['orchestrator_agent_id', p.orchestratorAgentId]);
        }
        if (p.orchestratorCwd !== undefined) assignments.push(['orchestrator_cwd', text(p.orchestratorCwd, 'orchestratorCwd', 4096)]);
        if (p.position !== undefined) assignments.push(['position', p.position]);
        if (p.hostId !== undefined) assignments.push(['host_id', p.hostId]);
        assignments.push(...autonomyAssignments(p.autonomy));
        for (const key of ['gitDeliveryConfig', 'gitDeliveryGoal', 'gitIntegration'] as const) {
          if (p[key] !== undefined) assignments.push([key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), p[key]]);
        }
        updateRow('workstreams', 'id=?', [input.id], [...assignments, ['revision', num(row.revision) + 1], ['updated_at', Math.max(at, num(row.updated_at))]]);
        const board = input.board ? appendBoard(input.id, input.board, at) : null;
        const revision = bump(input.id, true);
        return { workstream: workstreamRow(loadWorkstream(input.id)!), board, revision };
      });
    },

    /**
     * Deletes a non-default Workstream and its records; refused while one of its conversations is open.
     * Closed conversations keep their history under the default Workstream; sub-agent and Swarm member
     * timelines are deleted with it, as the Workstream folder was in the JSON store. Callers drain the
     * timeline journal first: a later session write would recreate a provisional owner row.
     */
    deleteWorkstream(input: { id: string; expectedRevision: number; at: number; mutation?: Mutation | null }) {
      return command('deleteWorkstream', input, () => {
        const row = loadWorkstream(input.id);
        if (!row) missing(`Workstream not found: ${input.id}`);
        if (row.is_default === 1) invalid('The default Workstream cannot be deleted');
        if (num(row.revision) !== input.expectedRevision) conflict(`Workstream ${input.id} changed (revision ${row.revision})`);
        if (sql("SELECT 1 FROM agent_sessions WHERE workstream_id=? AND kind='direct' AND closed_at IS NULL LIMIT 1").get(input.id)) {
          conflict('Open conversations still belong to this Workstream');
        }
        const movedConversations = sql(`UPDATE agent_sessions SET workstream_id=?, owner_workstream=NULL
          WHERE workstream_id=? AND kind='direct'`).run(DEFAULT_WORKSTREAM_ID, input.id).changes;
        const removedTimelines = sql("DELETE FROM agent_sessions WHERE workstream_id=? AND kind<>'direct'").run(input.id).changes;
        sql(`DELETE FROM system_wakes WHERE queue_key IN (SELECT 'task-agent:' || id FROM workstream_agents WHERE workstream_id=?)`).run(input.id);
        sql('DELETE FROM workstreams WHERE id=?').run(input.id);
        sql('DELETE FROM domain_revisions WHERE domain=?').run(`ws:${input.id}`);
        return { deleted: true, movedConversations: Number(movedConversations), removedTimelines: Number(removedTimelines), revision: bump(null, true) };
      });
    },

    bindRepo(input: { workstreamId: string; repo: RepoInput; makePrimary?: boolean; at: number; mutation?: Mutation | null }) {
      return command('bindRepo', input, () => {
        const row = requireWorkstream(input.workstreamId);
        const position = num(sql('SELECT COALESCE(MAX(position),-1)+1 AS n FROM workstream_repos WHERE workstream_id=?').get(input.workstreamId)!.n);
        insertRepo(input.workstreamId, input.repo, position);
        if (input.makePrimary || row.primary_repo_id === null) {
          sql('UPDATE workstreams SET primary_repo_id=? WHERE id=?').run(input.repo.repoId, input.workstreamId);
        }
        sql('UPDATE workstreams SET revision=revision+1, updated_at=MAX(updated_at,?) WHERE id=?').run(time(input.at, 'at'), input.workstreamId);
        return { workstream: workstreamRow(loadWorkstream(input.workstreamId)!), revision: bump(input.workstreamId, true) };
      });
    },

    /** Soft unbind: agents and tasks keep the id, which is never reused; the primary falls back to the first bound repo. */
    unbindRepo(input: { workstreamId: string; repoId: string; at: number; mutation?: Mutation | null }) {
      return command('unbindRepo', input, () => {
        const at = time(input.at, 'at');
        const row = requireWorkstream(input.workstreamId);
        const changed = sql('UPDATE workstream_repos SET removed_at=? WHERE workstream_id=? AND repo_id=? AND removed_at IS NULL')
          .run(at, input.workstreamId, input.repoId).changes;
        if (!changed) missing(`Repo not bound: ${input.repoId}`);
        if (row.primary_repo_id === input.repoId) {
          const next = sql('SELECT repo_id FROM workstream_repos WHERE workstream_id=? AND removed_at IS NULL ORDER BY position LIMIT 1').get(input.workstreamId);
          sql('UPDATE workstreams SET primary_repo_id=? WHERE id=?').run(str(next?.repo_id), input.workstreamId);
        }
        sql('UPDATE workstreams SET revision=revision+1, updated_at=MAX(updated_at,?) WHERE id=?').run(at, input.workstreamId);
        return { workstream: workstreamRow(loadWorkstream(input.workstreamId)!), revision: bump(input.workstreamId, true) };
      });
    },

    setActiveWorkstream(input: { workstreamId: string | null; expectedRevision?: number; at: number }) {
      return command('setActiveWorkstream', input, () => {
        const meta = sql('SELECT revision FROM workstream_app_meta WHERE singleton=1').get()!;
        if (input.expectedRevision !== undefined && num(meta.revision) !== input.expectedRevision) conflict('Workstream index changed');
        if (input.workstreamId !== null) requireWorkstream(input.workstreamId);
        sql('UPDATE workstream_app_meta SET active_workstream_id=?, revision=revision+1, updated_at=? WHERE singleton=1')
          .run(input.workstreamId, time(input.at, 'at'));
        return { ...appMeta(), revision: bump(null, true) };
      });
    },

    appMeta: () => appMeta(),

    getWorkstream({ id, includeRemovedRepos = false }: { id: string; includeRemovedRepos?: boolean }): WorkstreamRecord | null {
      const row = loadWorkstream(id);
      return row ? workstreamRow(row, includeRemovedRepos) : null;
    },

    listWorkstreams({ includeProvisional = false }: { includeProvisional?: boolean } = {}): WorkstreamRecord[] {
      return sql('SELECT * FROM workstreams WHERE (? OR provisional=0) ORDER BY provisional, position, created_at, id')
        .all(includeProvisional ? 1 : 0).map(row => workstreamRow(row));
    },

    // Agents --------------------------------------------------------------------------------------
    createAgent(input: { workstreamId: string; agent: AgentInput; at: number; board?: BoardInput | null; mutation?: Mutation | null }) {
      return command('createAgent', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        insertAgent(input.workstreamId, input.agent, at);
        touch(input.workstreamId, at);
        const board = input.board ? appendBoard(input.workstreamId, input.board, at) : null;
        return { agent: agentRow(loadAgent(input.workstreamId, input.agent.id)!), board, revision: bump(input.workstreamId) };
      });
    },

    updateAgent(input: { workstreamId: string; agentId: string; expectedRevision?: number; patch: AgentPatch; at: number; mutation?: Mutation | null }) {
      return command('updateAgent', input, () => {
        const at = time(input.at, 'at');
        const row = requireAgent(input.workstreamId, input.agentId);
        if (input.expectedRevision !== undefined && num(row.revision) !== input.expectedRevision) conflict(`Agent ${input.agentId} changed`);
        const wakes = input.patch?.status === 'running' || input.patch?.status === 'pending'
          || (input.patch?.waitingOn !== undefined && input.patch.waitingOn !== null);
        if (wakes && row.archived === 'computer-deleted') conflict(`Agent ${input.agentId} is archived and its workspace is deleted`);
        if (wakes && row.last_outcome_unknown === 1) conflict(`Agent ${input.agentId} has an unknown outcome; acknowledge it first`);
        if (input.patch?.repoId !== undefined && (input.patch.repoId ?? null) !== str(row.repo_id)) {
        checkBoundRepo(input.workstreamId, input.patch.repoId ?? null);
      }
        const assignments: Array<[string, unknown]> = [];
        for (const [key, value] of Object.entries(input.patch ?? {})) {
          const column = AGENT_PATCH_COLUMNS[key as keyof typeof AGENT_PATCH_COLUMNS];
          if (!column) invalid(`Field ${key} cannot be patched`);
          if (value !== undefined) assignments.push([column, value]);
        }
        updateRow('workstream_agents', 'workstream_id=? AND id=?', [input.workstreamId, input.agentId],
          [...assignments, ['revision', num(row.revision) + 1], ['updated_at', Math.max(at, num(row.updated_at))]]);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId) };
      });
    },

    /** I4: sets the sticky crash flag and drops any inspection token (it was bound to the previous state). */
    markOutcomeUnknown(input: { workstreamId: string; agentId: string; error?: string | null; at: number }) {
      return command('markOutcomeUnknown', input, () => {
        const at = time(input.at, 'at');
        requireAgent(input.workstreamId, input.agentId);
        sql(`UPDATE workstream_agents SET last_outcome_unknown=1, last_outcome_unknown_at=?, outcome_inspection=NULL,
          status='idle', waiting_on=NULL, last_error=COALESCE(?,last_error), revision=revision+1, updated_at=MAX(updated_at,?) WHERE workstream_id=? AND id=?`)
          .run(at, input.error ?? null, at, input.workstreamId, input.agentId);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId) };
      });
    },

    issueOutcomeInspection(input: { workstreamId: string; agentId: string; inspection: Json & { ackToken: string }; at: number }) {
      return command('issueOutcomeInspection', input, () => {
        const row = requireAgent(input.workstreamId, input.agentId);
        if (row.role === 'orchestrator') invalid("The orchestrator's own unknown outcome is cleared only by the person");
        if (row.last_outcome_unknown !== 1) conflict('Inspection is only issued while the outcome is unknown');
        if (row.archived === 'computer-deleted') conflict('The worktree is gone; the outcome cannot be inspected');
        text(input.inspection?.ackToken, 'ackToken', 200);
        sql('UPDATE workstream_agents SET outcome_inspection=?, revision=revision+1, updated_at=MAX(updated_at,?) WHERE workstream_id=? AND id=?')
          .run(JSON.stringify(input.inspection), time(input.at, 'at'), input.workstreamId, input.agentId);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId) };
      });
    },

    /**
     * Clears the sticky flag only with evidence: the one-time `ackToken` with a fresh measurement equal to
     * the inspected one (never for the orchestrator), or a person action the caller vouches for (a UI ack,
     * or a person message submitted after the flag was set). Archiving never clears it. A failed token
     * attempt is a committed refusal that burns the inspection, so the token cannot be retried.
     */
    clearOutcomeUnknown(input: {
      workstreamId: string; agentId: string; at: number;
      proof: { kind: 'ack-token'; token: string; current?: OutcomeSnapshot | null } | { kind: 'person-ui' } | { kind: 'person-message'; submittedAt: number };
    }) {
      return command('clearOutcomeUnknown', input, () => {
        const at = time(input.at, 'at');
        const row = requireAgent(input.workstreamId, input.agentId);
        const refuse = (code: OutcomeRefusal) => ({ agent: agentRow(row), revision: current(input.workstreamId), cleared: false as const, code });
        if (row.last_outcome_unknown !== 1) return refuse('not_unknown');
        const proof = input.proof;
        if (proof?.kind === 'ack-token') {
          if (row.role === 'orchestrator') return refuse('person_ack_required');
          if (row.archived === 'computer-deleted') return refuse('agent_deleted');
          const inspection = parseOrNull<Json>(row.outcome_inspection);
          if (!inspection) return refuse('not_inspected');
          const failure: OutcomeRefusal | null = typeof proof.token !== 'string' || proof.token !== inspection.ackToken ? 'ack_token_mismatch'
            : !proof.current || OUTCOME_SNAPSHOT_KEYS.some(k => (inspection[k] ?? null) !== (proof.current?.[k] ?? null)) ? 'outcome_changed'
            : null;
          if (failure) {
            sql('UPDATE workstream_agents SET outcome_inspection=NULL, revision=revision+1, updated_at=MAX(updated_at,?) WHERE workstream_id=? AND id=?')
              .run(at, input.workstreamId, input.agentId);
            return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId), cleared: false as const, code: failure };
          }
        } else if (proof?.kind === 'person-message') {
          if (!(time(proof.submittedAt, 'submittedAt') > num(row.last_outcome_unknown_at ?? 0))) conflict('The person message predates the unknown outcome');
        } else if (proof?.kind !== 'person-ui') {
          invalid('Missing proof');
        }
        sql(`UPDATE workstream_agents SET last_outcome_unknown=0, last_outcome_unknown_at=NULL, outcome_inspection=NULL, last_error=NULL,
          revision=revision+1, updated_at=MAX(updated_at,?) WHERE workstream_id=? AND id=?`).run(at, input.workstreamId, input.agentId);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId), cleared: true as const };
      });
    },

    /** Mirrors WorkstreamStore.archiveAgent: a forced archive of a running agent marks the outcome unknown. */
    archiveAgent(input: { workstreamId: string; agentId: string; state: string; force?: boolean; error?: string; at: number; mutation?: Mutation | null }) {
      return command('archiveAgent', input, () => {
        const at = time(input.at, 'at');
        const row = requireAgent(input.workstreamId, input.agentId);
        if (row.role === 'orchestrator') invalid('The orchestrator cannot be archived');
        const busy = row.status !== 'idle' || row.waiting_on !== null;
        if (busy && !input.force) conflict(`Agent ${input.agentId} is still busy`);
        if (row.archived === 'computer-deleted' && input.state === 'computer-kept') conflict('The workspace was already deleted');
        const interrupted = row.status === 'running';
        sql(`UPDATE system_wakes SET state='dropped',reason='agent_archived',settled_at=? WHERE queue_key=? AND state='queued'`)
          .run(at, `task-agent:${input.agentId}`);
        // Archiving never clears an unknown outcome; deleting the workspace only drops the inspection token.
        sql(`UPDATE workstream_agents SET archived=?4, archived_at=?2, status='idle', waiting_on=NULL, pending_message_count=0,
          last_outcome_unknown=CASE WHEN ?1 THEN 1 ELSE last_outcome_unknown END,
          last_outcome_unknown_at=CASE WHEN ?1 THEN ?2 ELSE last_outcome_unknown_at END,
          last_error=CASE WHEN ?1 THEN COALESCE(?3, last_error) ELSE last_error END,
          outcome_inspection=CASE WHEN ?1 OR ?4='computer-deleted' THEN NULL ELSE outcome_inspection END,
          revision=revision+1, updated_at=MAX(updated_at,?2) WHERE workstream_id=?5 AND id=?6`)
          .run(interrupted ? 1 : 0, at, input.error ?? null, input.state, input.workstreamId, input.agentId);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId) };
      });
    },

    restoreAgent(input: { workstreamId: string; agentId: string; at: number }) {
      return command('restoreAgent', input, () => {
        const row = requireAgent(input.workstreamId, input.agentId);
        if (row.archived === null) return { agent: agentRow(row), revision: current(input.workstreamId) };
        if (row.archived === 'computer-deleted') conflict(`Agent ${input.agentId}'s workspace is deleted; it cannot be revived`);
        if (row.last_outcome_unknown === 1) conflict(`Agent ${input.agentId} has an unknown outcome; acknowledge it before reviving`);
        sql('UPDATE workstream_agents SET archived=NULL, archived_at=NULL, revision=revision+1, updated_at=MAX(updated_at,?) WHERE workstream_id=? AND id=?')
          .run(time(input.at, 'at'), input.workstreamId, input.agentId);
        return { agent: agentRow(loadAgent(input.workstreamId, input.agentId)!), revision: bump(input.workstreamId) };
      });
    },

    getAgent({ workstreamId, agentId }: { workstreamId: string; agentId: string }): AgentRecord | null {
      const row = loadAgent(workstreamId, agentId);
      return row ? agentRow(row) : null;
    },

    listAgents({ workstreamId, includeArchived = false, swarmSessionId }: { workstreamId: string; includeArchived?: boolean; swarmSessionId?: string }): AgentRecord[] {
      const rows = swarmSessionId !== undefined
        ? sql('SELECT * FROM workstream_agents WHERE workstream_id=? AND swarm_id=? AND (? OR archived IS NULL) ORDER BY created_at, id')
          .all(workstreamId, swarmSessionId, includeArchived ? 1 : 0)
        : sql('SELECT * FROM workstream_agents WHERE workstream_id=? AND (? OR archived IS NULL) ORDER BY created_at, id')
          .all(workstreamId, includeArchived ? 1 : 0);
      return rows.map(agentRow);
    },

    // Swarms --------------------------------------------------------------------------------------
    createSwarm(input: { swarm: SwarmInput; at: number; board?: BoardInput | null; mutation?: Mutation | null }) {
      return command('createSwarm', input, () => {
        const at = time(input.at, 'at');
        const s = input.swarm;
        requireWorkstream(s.workstreamId);
        sql(`INSERT INTO swarms(id,workstream_id,mode,phase,title,objective,repo_root_path,target_branch,workspace_kind,channels,peer_wake_counts,
          budget_max_turns_warning,budget_total_turns,budget_started_at,budget_warned_at,next_seq,coordinator_session_id,coordinator_seen_seq,
          plan,member_ceiling,git_delivery_config,git_delivery_goal,git_integration,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?)`).run(text(s.id, 'swarm id', 128), s.workstreamId, s.mode, s.phase,
          s.title, s.objective, s.repoRootPath, s.targetBranch, s.workspaceKind ?? 'git', JSON.stringify(s.channels ?? []), JSON.stringify(s.peerWakeCounts ?? {}),
          s.budget.maxTurnsWarning, s.budget.totalTurns ?? 0, time(s.budget.startedAt, 'budget.startedAt'), s.budget.warnedAt ?? null,
          s.coordinatorSessionId ?? null, s.coordinatorSeenSeq ?? null, toDb('plan', s.plan), toDb('member_ceiling', s.memberCeiling),
          toDb('git_delivery_config', s.gitDeliveryConfig), s.gitDeliveryGoal ?? null, toDb('git_integration', s.gitIntegration), at, at);
        touch(s.workstreamId, at);
        const board = input.board ? appendBoard(s.workstreamId, input.board, at) : null;
        return { swarm: swarmRow(sql('SELECT * FROM swarms WHERE id=?').get(s.id)!), board, revision: bump(s.workstreamId, true) };
      });
    },

    updateSwarm(input: { workstreamId: string; swarmId: string; expectedRevision: number; patch: SwarmPatch; at: number; mutation?: Mutation | null }) {
      return command('updateSwarm', input, () => {
        const at = time(input.at, 'at');
        const row = sql('SELECT * FROM swarms WHERE id=? AND workstream_id=?').get(input.swarmId, input.workstreamId);
        if (!row) missing(`Swarm not found: ${input.swarmId}`);
        if (num(row.revision) !== input.expectedRevision) conflict(`Swarm ${input.swarmId} changed`);
        const map: Record<string, string> = {
          mode: 'mode', phase: 'phase', title: 'title', objective: 'objective', repoRootPath: 'repo_root_path', targetBranch: 'target_branch',
          channels: 'channels', peerWakeCounts: 'peer_wake_counts', coordinatorSessionId: 'coordinator_session_id',
          coordinatorSeenSeq: 'coordinator_seen_seq', plan: 'plan', memberCeiling: 'member_ceiling',
          gitDeliveryConfig: 'git_delivery_config', gitDeliveryGoal: 'git_delivery_goal', gitIntegration: 'git_integration',
        };
        const assignments: Array<[string, unknown]> = [];
        for (const [key, value] of Object.entries(input.patch ?? {})) {
          if (key === 'budget') continue;
          if (!map[key]) invalid(`Field ${key} cannot be patched`);
          if (value !== undefined) assignments.push([map[key], value]);
        }
        const budget = input.patch?.budget;
        if (budget?.maxTurnsWarning !== undefined) assignments.push(['budget_max_turns_warning', budget.maxTurnsWarning]);
        if (budget?.totalTurns !== undefined) assignments.push(['budget_total_turns', budget.totalTurns]);
        if (budget?.warnedAt !== undefined) assignments.push(['budget_warned_at', budget.warnedAt]);
        updateRow('swarms', 'id=?', [input.swarmId], [...assignments, ['revision', num(row.revision) + 1], ['updated_at', Math.max(at, num(row.updated_at))]]);
        return { swarm: swarmRow(sql('SELECT * FROM swarms WHERE id=?').get(input.swarmId)!), revision: bump(input.workstreamId) };
      });
    },

    getSwarm({ swarmId }: { swarmId: string }): SwarmRecord | null {
      const row = sql('SELECT * FROM swarms WHERE id=?').get(swarmId);
      return row ? swarmRow(row) : null;
    },

    listSwarms({ workstreamId }: { workstreamId: string }): SwarmRecord[] {
      return sql('SELECT * FROM swarms WHERE workstream_id=? AND retired=0 ORDER BY created_at, id').all(workstreamId).map(swarmRow);
    },

    // Tasks ---------------------------------------------------------------------------------------
    createTask(input: TaskInput) {
      return command('createTask', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        checkTaskJson(input.links, input.fields);
        checkBoundRepo(input.workstreamId, input.repoId ?? null);
        const allocated = sql('UPDATE workstreams SET next_task_number=next_task_number+1 WHERE id=? RETURNING next_task_number-1 AS n')
          .get(input.workstreamId)!;
        const number = num(allocated.n);
        const taskId = `TASK-${number}`;
        sql(`INSERT INTO tasks(workstream_id,number,task_id,title,notes,status,stage,fields,execution_mode,repo_id,assignee_agent_id,
          swarm_id,delivery_target,links,created_by_session_id,version,created_at,updated_at,completed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(input.workstreamId, number, taskId, text(input.title, 'title', 500),
          input.notes ?? '', input.status ?? 'todo', input.stage ?? null, JSON.stringify(input.fields ?? {}),
          input.executionMode ?? 'standalone', input.repoId ?? null, input.assigneeAgentId ?? null, input.swarmSessionId ?? null,
          input.deliveryTarget ?? 'none', JSON.stringify(input.links ?? []), input.createdBySessionId ?? null, at, at,
          input.status === 'done' || input.status === 'canceled' ? at : null);
        touch(input.workstreamId, at);
        const board = input.board ? appendBoard(input.workstreamId, { ...input.board, taskId: input.board.taskId ?? taskId }, at) : null;
        return { task: taskRow(loadTask(input.workstreamId, taskId)!), board, revision: bump(input.workstreamId) };
      });
    },

    /** Version CAS: a stale `expectedVersion` is refused, never merged over a newer task. */
    updateTask(input: { workstreamId: string; taskId: string; expectedVersion: number; patch: TaskPatch; at: number; board?: BoardInput | null; mutation?: Mutation | null }) {
      return command('updateTask', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        const row = loadTask(input.workstreamId, input.taskId);
        if (!row || row.deleted_at !== null) missing(`Task not found: ${input.taskId}`);
        if (num(row.version) !== input.expectedVersion) conflict(`Task ${input.taskId} is at version ${row.version}`);
        checkTaskJson(input.patch?.links, input.patch?.fields);
        if (input.patch?.repoId !== undefined && (input.patch.repoId ?? null) !== str(row.repo_id)) {
        checkBoundRepo(input.workstreamId, input.patch.repoId ?? null);
      }
        const map: Record<string, string> = {
          title: 'title', notes: 'notes', status: 'status', stage: 'stage', fields: 'fields', executionMode: 'execution_mode',
          repoId: 'repo_id', assigneeAgentId: 'assignee_agent_id', swarmSessionId: 'swarm_id', deliveryTarget: 'delivery_target',
          links: 'links', completedAt: 'completed_at',
        };
        const assignments: Array<[string, unknown]> = [];
        for (const [key, value] of Object.entries(input.patch ?? {})) {
          if (!map[key]) invalid(`Field ${key} cannot be patched`);
          if (value === undefined) continue;
          assignments.push([map[key], key === 'fields' || key === 'links' ? value ?? (key === 'fields' ? {} : []) : value]);
        }
        const status = input.patch?.status;
        if (status !== undefined && input.patch.completedAt === undefined && status !== row.status) {
          assignments.push(['completed_at', status === 'done' || status === 'canceled' ? at : null]);
        }
        // The version guard repeats in SQL so a concurrent writer on another connection cannot interleave.
        const changes = sql(`UPDATE tasks SET ${[...assignments.map(([c]) => `${c}=?`), 'version=version+1', 'updated_at=MAX(updated_at,?)'].join(',')}
          WHERE workstream_id=? AND task_id=? AND version=?`)
          .run(...assignments.map(([c, v]) => toDb(c, v)), at, input.workstreamId, input.taskId, input.expectedVersion).changes;
        if (changes !== 1) conflict(`Task ${input.taskId} changed`);
        touch(input.workstreamId, at);
        const board = input.board ? appendBoard(input.workstreamId, { ...input.board, taskId: input.board.taskId ?? input.taskId }, at) : null;
        return { task: taskRow(loadTask(input.workstreamId, input.taskId)!), board, revision: bump(input.workstreamId) };
      });
    },

    /** Soft delete: hidden from default listings; the number is never reused. */
    deleteTask(input: { workstreamId: string; taskId: string; expectedVersion?: number; at: number; mutation?: Mutation | null }) {
      return command('deleteTask', input, () => {
        const at = time(input.at, 'at');
        const row = loadTask(input.workstreamId, input.taskId);
        if (!row) missing(`Task not found: ${input.taskId}`);
        if (row.deleted_at !== null) return { deleted: false, task: taskRow(row), revision: current(input.workstreamId) };
        if (input.expectedVersion !== undefined && num(row.version) !== input.expectedVersion) conflict(`Task ${input.taskId} is at version ${row.version}`);
        sql('UPDATE tasks SET deleted_at=?, updated_at=MAX(updated_at,?), version=version+1 WHERE workstream_id=? AND task_id=?')
          .run(at, at, input.workstreamId, input.taskId);
        return { deleted: true, task: taskRow(loadTask(input.workstreamId, input.taskId)!), revision: bump(input.workstreamId) };
      });
    },

    getTask({ workstreamId, taskId, includeDeleted = false }: { workstreamId: string; taskId: string; includeDeleted?: boolean }): TaskRecord | null {
      const row = loadTask(workstreamId, taskId);
      return row && (includeDeleted || row.deleted_at === null) ? taskRow(row) : null;
    },

    /** Keyset page by task number (ascending). */
    listTasks({ workstreamId, statuses, includeDeleted = false, afterNumber = 0, limit = 50 }: {
      workstreamId: string; statuses?: string[]; includeDeleted?: boolean; afterNumber?: number; limit?: number;
    }) {
      const size = Math.min(Math.max(1, Math.floor(limit)), LIST_PAGE_LIMIT);
      const rows = statuses?.length
        ? sql(`SELECT * FROM tasks WHERE workstream_id=? AND status IN (SELECT value FROM json_each(?)) AND (? OR deleted_at IS NULL)
            AND number>? ORDER BY number LIMIT ?`).all(workstreamId, JSON.stringify(statuses), includeDeleted ? 1 : 0, afterNumber, size + 1)
        : sql('SELECT * FROM tasks WHERE workstream_id=? AND (? OR deleted_at IS NULL) AND number>? ORDER BY number LIMIT ?')
          .all(workstreamId, includeDeleted ? 1 : 0, afterNumber, size + 1);
      const tasks = rows.slice(0, size).map(taskRow);
      return { tasks, more: rows.length > size, nextAfter: tasks.length ? tasks[tasks.length - 1].number : afterNumber };
    },

    // Board ---------------------------------------------------------------------------------------
    appendBoardEvent(input: { workstreamId: string; event: BoardInput; at: number; mutation?: Mutation | null }) {
      return command('appendBoardEvent', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        return { event: appendBoard(input.workstreamId, input.event, at), revision: bump(input.workstreamId) };
      });
    },

    /**
     * Cursor page on (workstream_id, seq). With `after`: events seq > after, oldest first. Otherwise the
     * newest events before `before` (or the end), returned oldest first. No size cap on stored history.
     */
    boardPage({ workstreamId, after, before, channel, limit = 50 }: { workstreamId: string; after?: number; before?: number; channel?: string; limit?: number }) {
      const size = Math.min(Math.max(1, Math.floor(limit)), BOARD_PAGE_LIMIT);
      if (after !== undefined && before !== undefined) invalid('Choose one board cursor');
      const filter = channel ? ' AND channel=?' : '';
      const params = channel ? [channel, size + 1] : [size + 1];
      if (after !== undefined && after !== null) {
        const rows = sql(`SELECT * FROM board_events WHERE workstream_id=? AND seq>?${filter} ORDER BY seq LIMIT ?`).all(workstreamId, after, ...params);
        const events = rows.slice(0, size).map(boardRow);
        return { events, more: rows.length > size, cursor: events.length ? events[events.length - 1].seq : after };
      }
      const rows = sql(`SELECT * FROM board_events WHERE workstream_id=? AND seq<?${filter} ORDER BY seq DESC LIMIT ?`)
        .all(workstreamId, before ?? Number.MAX_SAFE_INTEGER, ...params);
      const events = rows.slice(0, size).map(boardRow).reverse();
      return { events, more: rows.length > size, cursor: events.length ? events[0].seq : (before ?? null) };
    },

    // AskUser -------------------------------------------------------------------------------------
    enqueueAskUser(input: {
      workstreamId: string; id: string; askedByAgentId: string; taskId?: string | null; questions: Json[];
      supersedes?: string[]; replacePending?: boolean; at: number; board?: BoardInput | null; mutation?: Mutation | null;
    }) {
      return command('enqueueAskUser', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        const taskId = input.taskId ?? null;
        for (const id of input.supersedes ?? []) {
          const row = sql('SELECT status FROM ask_user_items WHERE workstream_id=? AND id=?').get(input.workstreamId, id);
          if (row?.status !== 'pending') missing(`Pending question not found: ${id}`);
        }
        // The new card goes in first so superseded rows can reference it.
        sql(`INSERT INTO ask_user_items(id,workstream_id,asked_by_agent_id,task_id,status,questions,created_at)
          VALUES (?,?,?,?,'pending',?,?)`).run(text(input.id, 'ask id', 128), input.workstreamId, input.askedByAgentId, taskId,
          JSON.stringify(input.questions), at);
        const replaced = sql(`UPDATE ask_user_items SET status='superseded', superseded_by_id=?1, answered_at=?2
          WHERE workstream_id=?3 AND status='pending' AND id<>?1 AND (id IN (SELECT value FROM json_each(?4))
            OR (?5 AND asked_by_agent_id=?6 AND task_id IS ?7)) RETURNING id`)
          .all(input.id, at, input.workstreamId, JSON.stringify(input.supersedes ?? []), input.replacePending ? 1 : 0,
            input.askedByAgentId, taskId).map(r => String(r.id));
        const board = input.board ? appendBoard(input.workstreamId, input.board, at) : null;
        return {
          item: askRow(sql('SELECT * FROM ask_user_items WHERE id=?').get(input.id)!), superseded: replaced.sort(), board,
          revision: bump(input.workstreamId),
        };
      });
    },

    /** answered / dismissed by the person, withdrawn by the asker; only a pending card can settle. */
    settleAskUser(input: {
      workstreamId: string; id: string; status: 'answered' | 'dismissed' | 'withdrawn'; answers?: Json | null; byAgentId?: string;
      at: number; board?: BoardInput | null; mutation?: Mutation | null;
    }) {
      return command('settleAskUser', input, () => {
        const at = time(input.at, 'at');
        if (!['answered', 'dismissed', 'withdrawn'].includes(input.status)) invalid('Invalid settle status');
        const row = sql('SELECT * FROM ask_user_items WHERE workstream_id=? AND id=?').get(input.workstreamId, input.id);
        if (!row) missing(`Question not found: ${input.id}`);
        if (input.status === 'withdrawn' && row.asked_by_agent_id !== input.byAgentId) conflict('Only the asker may withdraw');
        const changes = sql(`UPDATE ask_user_items SET status=?, answers=?, answered_at=? WHERE workstream_id=? AND id=? AND status='pending'`)
          .run(input.status, input.status === 'answered' ? JSON.stringify(input.answers ?? {}) : null, at, input.workstreamId, input.id).changes;
        if (!changes) conflict(`Question ${input.id} is already ${row.status}`);
        const board = input.board ? appendBoard(input.workstreamId, input.board, at) : null;
        return { item: askRow(sql('SELECT * FROM ask_user_items WHERE id=?').get(input.id)!), board, revision: bump(input.workstreamId) };
      });
    },

    listAskUser({ workstreamId, status, limit = 50, after }: {
      workstreamId: string; status?: string; limit?: number; after?: { createdAt: number; id: string } | null;
    }) {
      const size = Math.min(Math.max(1, Math.floor(limit)), LIST_PAGE_LIMIT);
      const ca = after?.createdAt ?? -1;
      const id = after?.id ?? '';
      const rows = status
        ? sql(`SELECT * FROM ask_user_items WHERE workstream_id=? AND status=? AND (created_at,id) > (?,?) ORDER BY created_at, id LIMIT ?`)
          .all(workstreamId, status, ca, id, size + 1)
        : sql(`SELECT * FROM ask_user_items WHERE workstream_id=? AND (created_at,id) > (?,?) ORDER BY created_at, id LIMIT ?`)
          .all(workstreamId, ca, id, size + 1);
      const items = rows.slice(0, size).map(askRow);
      const last = items[items.length - 1];
      return { items, more: rows.length > size, cursor: last ? { createdAt: last.createdAt, id: last.id } : after ?? null };
    },

    // Shared Space --------------------------------------------------------------------------------
    /**
     * Step 1 of a document write: version CAS and a durable intent with the expected old hash and the
     * new hash. No file is touched here; the caller then stages, publishes and calls finishSharedWrite.
     */
    beginSharedWrite(input: {
      id: string; workstreamId: string; path: string; mime: string; sizeBytes: number; sha256: string; actor: string;
      expectedVersion?: number; newDocId: string; at: number; board?: BoardInput | null;
    }) {
      return immediate(db, () => {
        const at = time(input.at, 'at');
        const problem = sharedSpacePathProblem(input.path) ?? sharedSpaceWorkstreamProblem(input.workstreamId);
        if (problem) invalid(`Invalid shared-space target (${problem})`);
        if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.id)) invalid('Invalid operation id');
        if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > SHARED_SPACE_MAX_DOC_BYTES) invalid('Document too large');
        requireWorkstream(input.workstreamId);
        const key = input.path.toLowerCase();
        if (sql("SELECT 1 FROM file_operations WHERE workstream_id=? AND path_key=? AND state='pending'").get(input.workstreamId, key)) {
          conflict('Another write to this document has not settled');
        }
        const doc = sql('SELECT * FROM shared_space_docs WHERE workstream_id=? AND path_key=?').get(input.workstreamId, key);
        const current = doc ? num(doc.version) : 0;
        const expected = input.expectedVersion;
        if (doc ? expected !== current : expected !== undefined && expected !== 0) {
          return { ok: false as const, code: 'version_conflict' as const, currentVersion: current, path: doc ? String(doc.path) : input.path };
        }
        const path = doc ? String(doc.path) : input.path;
        const staging = `.staging/${input.id}`;
        sql(`INSERT INTO file_operations(id,workstream_id,kind,doc_id,path,path_key,mime,size_bytes,before_sha,after_sha,base_version,actor,staging,
          board,state,created_at) VALUES (?,?,'shared-doc-write',?,?,?,?,?,?,?,?,?,?,?,'pending',?)`)
          .run(text(input.id, 'operation id', 128), input.workstreamId, doc ? String(doc.id) : text(input.newDocId, 'doc id', 128), path, key,
            input.mime, input.sizeBytes, doc ? String(doc.sha256) : null, input.sha256, current, text(input.actor, 'actor', 200), staging,
            input.board ? JSON.stringify(input.board) : null, at);
        return { ok: true as const, intent: intentRow(sql('SELECT * FROM file_operations WHERE id=?').get(input.id)!) };
      });
    },

    /** Step 2: the bytes are proven on disk; commit the document row, optional board event and close the intent. */
    finishSharedWrite(input: { id: string; at: number }) {
      return immediate(db, () => {
        const at = time(input.at, 'at');
        const row = sql("SELECT * FROM file_operations WHERE id=? AND state='pending'").get(input.id);
        if (!row) missing(`No pending write: ${input.id}`);
        const op = intentRow(row);
        const doc = sql('SELECT * FROM shared_space_docs WHERE id=?').get(op.docId);
        if (doc) {
          if (num(doc.version) !== op.baseVersion || doc.sha256 !== op.before) conflict('Document changed while the write was in flight');
          sql(`UPDATE shared_space_docs SET mime=?, size_bytes=?, version=version+1, sha256=?, updated_by=?, updated_at=MAX(updated_at,?) WHERE id=?`)
            .run(op.mime, op.sizeBytes, op.after, op.actor, at, op.docId);
        } else {
          sql(`INSERT INTO shared_space_docs(id,workstream_id,path,path_key,mime,size_bytes,version,sha256,created_by,updated_by,created_at,updated_at)
            VALUES (?,?,?,?,?,?,1,?,?,?,?,?)`).run(op.docId, op.workstreamId, op.path, op.path.toLowerCase(), op.mime, op.sizeBytes,
            op.after, op.actor, op.actor, at, at);
        }
        sql('DELETE FROM file_operations WHERE id=?').run(op.id);
        const boardInput = parseOrNull<BoardInput>(row.board);
        const board = boardInput ? appendBoard(op.workstreamId, boardInput, at) : null;
        touch(op.workstreamId, at);
        return { doc: docRow(sql('SELECT * FROM shared_space_docs WHERE id=?').get(op.docId)!), board, revision: bump(op.workstreamId) };
      });
    },

    /**
     * Step 2 when the bytes were not published. `unchanged`: the target still holds the old bytes, so the
     * intent is dropped. `conflict`: someone else changed the file; the disk bytes become a new version by
     * `host-recovery` (or nothing when the file is gone) and the intent stays as a settled conflict record.
     */
    abortSharedWrite(input: { id: string; outcome: 'unchanged' | 'conflict'; disk: { sha256: string; sizeBytes: number } | null; conflictCopy?: string | null; at: number }) {
      return immediate(db, () => {
        const at = time(input.at, 'at');
        const row = sql("SELECT * FROM file_operations WHERE id=? AND state='pending'").get(input.id);
        if (!row) missing(`No pending write: ${input.id}`);
        const op = intentRow(row);
        if (input.outcome === 'unchanged') {
          sql('DELETE FROM file_operations WHERE id=?').run(op.id);
          return { currentVersion: op.baseVersion, doc: null, revision: current(op.workstreamId) };
        }
        const doc = sql('SELECT * FROM shared_space_docs WHERE id=?').get(op.docId);
        if (input.disk && input.disk.sha256 !== (doc ? doc.sha256 : null)) {
          if (doc) {
            sql(`UPDATE shared_space_docs SET size_bytes=?, version=version+1, sha256=?, updated_by='host-recovery', updated_at=MAX(updated_at,?) WHERE id=?`)
              .run(input.disk.sizeBytes, input.disk.sha256, at, op.docId);
          } else {
            sql(`INSERT INTO shared_space_docs(id,workstream_id,path,path_key,mime,size_bytes,version,sha256,created_by,updated_by,created_at,updated_at)
              VALUES (?,?,?,?,?,?,1,?,'host-recovery','host-recovery',?,?)`).run(op.docId, op.workstreamId, op.path, op.path.toLowerCase(),
              op.mime, input.disk.sizeBytes, input.disk.sha256, at, at);
          }
        }
        sql("UPDATE file_operations SET state='conflict', conflict_copy=?, disk_sha=?, settled_at=? WHERE id=?")
          .run(input.conflictCopy ?? null, input.disk?.sha256 ?? null, at, op.id);
        const latest = sql('SELECT version FROM shared_space_docs WHERE id=?').get(op.docId);
        return { currentVersion: latest ? num(latest.version) : 0,
          doc: latest ? docRow(sql('SELECT * FROM shared_space_docs WHERE id=?').get(op.docId)!) : null, revision: bump(op.workstreamId) };
      });
    },

    pendingSharedWrites(): SharedWriteIntent[] {
      return sql("SELECT * FROM file_operations WHERE state='pending' ORDER BY created_at, id").all().map(intentRow);
    },

    sharedConflicts({ workstreamId }: { workstreamId: string }): SharedWriteIntent[] {
      return sql("SELECT * FROM file_operations WHERE workstream_id=? AND state='conflict' ORDER BY settled_at, id").all(workstreamId).map(intentRow);
    },

    /** Register an external editor's bytes only against the exact version read, never across an unsettled publish. */
    observeSharedEdit(input: { workstreamId: string; id: string; version: number; sha256: string; sizeBytes: number; at: number }) {
      return immediate(db, () => {
        const at = time(input.at, 'at');
        if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > SHARED_SPACE_MAX_DOC_BYTES) invalid('Document too large');
        const row = sql(`UPDATE shared_space_docs SET size_bytes=?,version=version+1,sha256=?,updated_by='host-recovery',updated_at=MAX(updated_at,?)
          WHERE workstream_id=? AND id=? AND version=? AND sha256<>? AND NOT EXISTS
            (SELECT 1 FROM file_operations WHERE workstream_id=? AND doc_id=? AND state='pending') RETURNING *`)
          .get(input.sizeBytes, input.sha256, at, input.workstreamId, input.id, input.version, input.sha256, input.workstreamId, input.id);
        if (!row) return null;
        bump(input.workstreamId);
        return docRow(row);
      });
    },

    /**
     * Removes a document row and its comments under an optional version CAS. Refused while a write to the
     * same path has not settled; the caller removes the bytes afterwards (an orphaned file is never listed).
     */
    deleteSharedDoc(input: { workstreamId: string; path: string; expectedVersion?: number; at: number; board?: BoardInput | null }) {
      return immediate(db, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        const key = String(input.path).toLowerCase();
        if (sql("SELECT 1 FROM file_operations WHERE workstream_id=? AND path_key=? AND state='pending'").get(input.workstreamId, key)) {
          conflict('Another write to this document has not settled');
        }
        const row = sql('SELECT * FROM shared_space_docs WHERE workstream_id=? AND path_key=?').get(input.workstreamId, key);
        if (!row) return { ok: false as const, code: 'not_found' as const, currentVersion: 0 };
        const doc = docRow(row);
        if (input.expectedVersion !== undefined && input.expectedVersion !== doc.version) {
          return { ok: false as const, code: 'version_conflict' as const, currentVersion: doc.version };
        }
        sql('DELETE FROM shared_space_comments WHERE workstream_id=? AND doc_id=?').run(input.workstreamId, doc.id);
        sql('DELETE FROM shared_space_docs WHERE id=?').run(doc.id);
        const board = input.board ? appendBoard(input.workstreamId, input.board, at) : null;
        touch(input.workstreamId, at);
        return { ok: true as const, doc, board, revision: bump(input.workstreamId) };
      });
    },

    getSharedDoc({ workstreamId, path }: { workstreamId: string; path: string }): SharedDocRecord | null {
      const row = sql('SELECT * FROM shared_space_docs WHERE workstream_id=? AND path_key=?').get(workstreamId, String(path).toLowerCase());
      return row ? docRow(row) : null;
    },

    listSharedDocs({ workstreamId, prefix = '' }: { workstreamId: string; prefix?: string }): SharedDocRecord[] {
      return sql(`SELECT * FROM shared_space_docs WHERE workstream_id=? AND substr(path_key,1,length(?))=? ORDER BY path_key`)
        .all(workstreamId, prefix.toLowerCase(), prefix.toLowerCase()).map(docRow);
    },

    addSharedComment(input: { workstreamId: string; id: string; docPath: string; anchorText?: string | null; author: string; body: string; at: number; mutation?: Mutation | null }) {
      return command('addSharedComment', input, () => {
        const at = time(input.at, 'at');
        requireWorkstream(input.workstreamId);
        const doc = sql('SELECT id FROM shared_space_docs WHERE workstream_id=? AND path_key=?').get(input.workstreamId, String(input.docPath).toLowerCase());
        if (!doc) missing(`Document not found: ${input.docPath}`);
        sql(`INSERT INTO shared_space_comments(id,workstream_id,doc_id,anchor_text,author,body,status,created_at) VALUES (?,?,?,?,?,?,'open',?)`)
          .run(text(input.id, 'comment id', 128), input.workstreamId, String(doc.id), optText(input.anchorText, 'anchorText', 500),
            String(input.author ?? '').trim(), String(input.body ?? '').trim(), at);
        return { comment: sharedComment(input.id)!, revision: bump(input.workstreamId) };
      });
    },

    resolveSharedComment(input: { workstreamId: string; id: string; at: number }) {
      return command('resolveSharedComment', input, () => {
        const row = sql('SELECT status FROM shared_space_comments WHERE workstream_id=? AND id=?').get(input.workstreamId, input.id);
        if (!row) missing(`Comment not found: ${input.id}`);
        if (row.status === 'resolved') return { comment: sharedComment(input.id)!, revision: current(input.workstreamId) };
        sql("UPDATE shared_space_comments SET status='resolved', resolved_at=? WHERE id=?").run(time(input.at, 'at'), input.id);
        return { comment: sharedComment(input.id)!, revision: bump(input.workstreamId) };
      });
    },

    sharedComment: ({ id }: { id: string }) => sharedComment(id),

    listSharedComments({ workstreamId, docPath }: { workstreamId: string; docPath?: string }): SharedCommentRecord[] {
      const rows = docPath === undefined
        ? sql(`SELECT c.*, d.path AS doc_path FROM shared_space_comments c JOIN shared_space_docs d ON d.id=c.doc_id
            WHERE c.workstream_id=? ORDER BY c.created_at, c.rowid, c.id`).all(workstreamId)
        : sql(`SELECT c.*, d.path AS doc_path FROM shared_space_comments c JOIN shared_space_docs d ON d.id=c.doc_id
            WHERE c.workstream_id=? AND d.path_key=? ORDER BY c.created_at, c.rowid, c.id`).all(workstreamId, docPath.toLowerCase());
      return rows.map(commentRow);
    },

    // Revisions -----------------------------------------------------------------------------------
    orchestrationRevisions({ workstreamIds = [] }: { workstreamIds?: string[] } = {}) {
      const get = (domain: string) => num(sql('SELECT revision FROM domain_revisions WHERE domain=?').get(domain)?.revision ?? 0);
      return { workstreams: get('workstreams'), byWorkstream: Object.fromEntries(workstreamIds.map(id => [id, get(`ws:${id}`)])) };
    },

    receipt({ scope, id }: Mutation) {
      const row = sql('SELECT action,state,result,created_at FROM mutation_receipts WHERE caller_scope=? AND mutation_id=?').get(scope, id);
      return row ? { action: String(row.action), state: String(row.state), result: parseOrNull<Json>(row.result), createdAt: num(row.created_at) } : null;
    },
    ...deliveryRepository({
      sql, tx: fn => (composing ? fn() : immediate(db, fn)), bump: id => bump(id),
      appendBoard: (workstreamId, input, at) => appendBoard(workstreamId, input as BoardInput, at),
    }),
  };
  return {
    ...api,
    commitRuntime(edits: EditOf<typeof api>[]): void {
      immediate(db, () => {
        composing = true;
        try {
          for (const edit of edits) {
            if ('mutation' in edit.input && edit.input.mutation) invalid('Receipted commands must run independently');
            const result = api[edit.method](edit.input as never);
            if (edit.allocated !== undefined) {
              const allocation = result as { event?: BoardEventRecord; task?: TaskRecord };
              const allocated = allocation.event?.seq ?? allocation.task?.number;
              if (allocated !== edit.allocated) conflict('Runtime allocation changed');
            }
            if (edit.cleared !== undefined && (!('cleared' in result) || result.cleared !== edit.cleared)) conflict('Outcome evidence changed');
          }
        } finally { composing = false; }
      });
    },
  };
}

export type OrchestrationRepository = ReturnType<typeof orchestrationRepository>;
export type RuntimeEdit = EditOf<Omit<OrchestrationRepository, 'commitRuntime'>>;
type EditOf<T> = { [K in keyof T]: T[K] extends (arg: infer A) => unknown ? A extends { at: number } ?
  K extends 'recoverRuntime' | 'recoverDelivery' | 'sweepDelivery' | 'resolveOutboxReview' | 'observeSharedEdit' | 'beginSharedWrite' | 'finishSharedWrite' | 'abortSharedWrite' | 'deleteSharedDoc' | 'deleteWorkstream' ? never :
  { method: K; input: A; allocated?: number; cleared?: boolean } : never : never }[keyof T];
export type OrchestrationCall = { [K in keyof OrchestrationRepository]: { method: K; args: Parameters<OrchestrationRepository[K]> } }[keyof OrchestrationRepository];
export type OrchestrationState = { [K in keyof OrchestrationRepository]: (...args: Parameters<OrchestrationRepository[K]>) => Promise<ReturnType<OrchestrationRepository[K]>> };

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { createAppTables, migrateAppV2, verifyAppTables } from '../dist-electron/persistence/sqlite/app-state.js';
import { createOrchestrationTables, migrateRuntimeV2, orchestrationRepository } from '../dist-electron/persistence/sqlite/runtime-orchestration.js';

test('v1 tables rebuild to v2 with rows and foreign keys intact', async t => {
  const app = new DatabaseSync(':memory:'); const runtime = new DatabaseSync(':memory:');
  t.after(() => { app.close(); runtime.close(); });
  createAppTables(app); createOrchestrationTables(runtime);
  app.prepare('INSERT INTO memory_projects VALUES(?,?,?,?)').run('p','/a','identity',1);
  runtime.exec("INSERT INTO workstream_repos(workstream_id,repo_id,label,root_path,root_key,default_branch,host_id,position,added_at) VALUES('ws_default','r','R','/a','/a','main','local',0,1)");
  runtime.exec("INSERT INTO swarms(id,workstream_id,mode,phase,title,objective,repo_root_path,target_branch,channels,peer_wake_counts,budget_max_turns_warning,budget_total_turns,budget_started_at,next_seq,created_at,updated_at) VALUES('s','ws_default','swarm','executing','S','Goal','/a','main','[]','{}',40,0,1,1,1,1)");
  runtime.exec("INSERT INTO workstream_agents(id,workstream_id,role,title,handle,status,cli_id,read_only,repo_id,workspace_mode,cwd,owns_branch,swarm_id,created_at,updated_at) VALUES('a','ws_default','swarm-member','A','agent','idle','codex',0,'r','worktree','/a',0,'s',1,1)");
  app.exec('BEGIN IMMEDIATE'); migrateAppV2(app); app.exec('COMMIT');
  runtime.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE'); migrateRuntimeV2(runtime); runtime.exec('COMMIT; PRAGMA foreign_keys=ON');
  assert.equal(app.prepare("SELECT kind FROM memory_projects WHERE project_id='p'").get().kind, 'git');
  assert.equal(runtime.prepare("SELECT kind FROM workstream_repos WHERE repo_id='r'").get().kind, 'git');
  assert.equal(runtime.prepare("SELECT workspace_kind FROM swarms WHERE id='s'").get().workspace_kind, 'git');
  assert.equal(runtime.prepare("SELECT workspace_mode FROM workstream_agents WHERE id='a'").get().workspace_mode, 'worktree');
  runtime.exec("INSERT INTO workstream_repos(workstream_id,repo_id,label,root_path,root_key,default_branch,kind,git_state,host_id,position,added_at) VALUES('ws_default','f','F','/b','/b',NULL,'folder','none','local',1,1)");
  runtime.exec("INSERT INTO swarms(id,workstream_id,mode,phase,title,objective,repo_root_path,target_branch,workspace_kind,channels,peer_wake_counts,budget_max_turns_warning,budget_total_turns,budget_started_at,next_seq,created_at,updated_at) VALUES('sf','ws_default','swarm','executing','Folder','Goal','/b',NULL,'folder','[]','{}',40,0,1,1,1,1)");
  runtime.exec("INSERT INTO workstream_agents(id,workstream_id,role,title,handle,status,cli_id,read_only,repo_id,workspace_mode,cwd,owns_branch,swarm_id,last_snapshot_id,created_at,updated_at) VALUES('af','ws_default','swarm-member','Folder agent','folder-agent','idle','codex',0,'f','shared-folder','/b',0,'sf','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,1)");
  orchestrationRepository(runtime).updateRepo({ workstreamId: 'ws_default', repoId: 'f', label: 'Renamed folder', defaultBranch: null, at: 2 });
  assert.equal(runtime.prepare("SELECT label FROM workstream_repos WHERE repo_id='f'").get().label, 'Renamed folder');
  assert.equal(runtime.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('new Profile initializes at schema v2', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-v2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = await openProfile(join(root, 'profile'));
  await profile.close();
  for (const kind of ['app-state', 'runtime']) {
    const db = new DatabaseSync(join(root, 'profile', `${kind}.db`), { readOnly: true });
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    db.close();
  }
});

test('whole v1 Profile upgrades in order and preserves project and task history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-v1-full-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'profile');
  const moduleUrl = new URL('../dist-electron/persistence/sqlite/profile.js', import.meta.url).href;
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.moduleUrl).then(async ({ Profile }) => {
      const v1 = new Profile({ target: 1, steps: [] });
      await v1.open(workerData.dir);
      v1.orchestrate({ method: 'createTask', args: [{ workstreamId: 'ws_default', title: 'historic task', at: 5 }] });
      v1.close();
      const { DatabaseSync } = require('node:sqlite');
      const app = new DatabaseSync(require('node:path').join(workerData.dir, 'app-state.db'));
      app.prepare('INSERT INTO memory_projects VALUES(?,?,?,?)').run('project-1', '/repo/.git', 'dev:ino', 5); app.close();
      const runtime = new DatabaseSync(require('node:path').join(workerData.dir, 'runtime.db'));
      runtime.exec("INSERT INTO workstream_repos(workstream_id,repo_id,label,root_path,root_key,default_branch,host_id,position,added_at) VALUES('ws_default','r','R','/a','/a','main','local',0,1)");
      runtime.exec("INSERT INTO swarms(id,workstream_id,mode,phase,title,objective,repo_root_path,target_branch,channels,peer_wake_counts,budget_max_turns_warning,budget_total_turns,budget_started_at,next_seq,created_at,updated_at) VALUES('s','ws_default','swarm','executing','S','Goal','/a','main','[]','{}',40,0,1,1,1,1)");
      runtime.exec("INSERT INTO workstream_agents(id,workstream_id,role,title,handle,status,cli_id,read_only,repo_id,workspace_mode,cwd,owns_branch,swarm_id,created_at,updated_at) VALUES('a','ws_default','swarm-member','A','agent','idle','codex',0,'r','worktree','/a',0,'s',1,1)"); runtime.close();
      parentPort.postMessage('done');
    }).catch(e => parentPort.postMessage(String(e)));`, { eval: true, workerData: { moduleUrl, dir } });
  assert.equal((await once(worker, 'message'))[0], 'done');
  await worker.terminate();
  const upgraded = await openProfile(dir);
  assert.equal((await upgraded.appState.projects())[0].projectId, 'project-1');
  assert.equal((await upgraded.orchestration.listTasks({ workstreamId: 'ws_default' })).tasks[0].title, 'historic task');
  assert.equal((await upgraded.orchestration.getAgent({ workstreamId: 'ws_default', agentId: 'a' })).workspaceMode, 'worktree');
  await upgraded.close();
  for (const kind of ['app-state', 'runtime']) {
    const db = new DatabaseSync(join(dir, `${kind}.db`), { readOnly: true });
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  }
});

test('v2 application validation requires memory project columns', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createAppTables(db); migrateAppV2(db); db.exec('PRAGMA user_version=2');
    verifyAppTables(db);
    db.exec('DROP INDEX memory_projects_folder_root; ALTER TABLE memory_projects DROP COLUMN folder_root');
    assert.throws(() => verifyAppTables(db), /Missing memory project v2 columns/);
  } finally { db.close(); }
});

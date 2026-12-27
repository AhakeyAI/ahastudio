import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inspectWorkspaceDirectory } from '../dist-electron/git/workspace-inspect.js';
import { makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

for (const mode of ['folder', 'empty-folder', 'unborn']) {
  test(`P0b Workstream ${mode}: binding remains read-only and writable tasks share the directory`, async t => {
    const root = tmpDir(t, 'aha-p0b-ws-');
    const workspace = join(root, 'project'); mkdirSync(workspace);
    if (mode === 'unborn') execFileSync('git', ['init', '-q', workspace]);
    const before = readdirSync(workspace).sort();
    const inspected = await inspectWorkspaceDirectory(workspace, { checkSelectable: true });
    assert.equal(inspected.ok, true);
    const rt = await makeRuntime(t, { root, repo: workspace,
      repoBinding: { kind: inspected.gitState === 'ready' ? 'git' : inspected.kind, gitState: inspected.gitState, defaultBranch: inspected.kind === 'git' ? inspected.branch ?? 'main' : null },
    });
    assert.deepEqual(readdirSync(workspace).sort(), before, 'creating the Workstream writes no project files');
    const stored = rt.store.getWorkstream(rt.ws.id).repos[0];
    assert.equal(stored.kind, inspected.kind);
    assert.equal(stored.gitState, inspected.gitState);
    assert.equal(stored.defaultBranch, inspected.kind === 'folder' ? null : inspected.branch);
    const writable = rt.service.runner.planAgent(rt.ws, { role: 'task-agent', title: 'write', handle: 'write', cliId: 'codex' });
    assert.equal(writable.agent.workspaceMode, 'shared-folder');
    assert.equal(writable.worktree, null);
    assert.equal(writable.agent.worktreePath, null);
    const reader = rt.service.runner.planAgent(rt.ws, { role: 'task-agent', title: 'read', handle: 'read', cliId: 'codex', readOnly: true });
    assert.equal(reader.agent.workspaceMode, 'inherit');
    assert.equal(reader.worktree, null);
    for (const tool of ['GitCommit', 'GitPush', 'GitMerge', 'GitCleanup']) await assert.rejects(rt.service.gitTool(rt.service.personCaller(rt.ws.id), tool, {}), error => error.code === 'git_capability_unavailable');
  });
}

// Phase 4 right-panel review loop (renderer pure logic transpiled from src/lib directly): the list /
// preview split, main-stage preview tabs, desktop-session + Orchestrator + PTY prompt targets,
// conversation prompt framing, composer delivery, and the unified diff display model.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { workspaceStateSetSchema } from '../dist-electron/ipc/shell-pty.js';

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadTs = async (relPath, rewrites = {}) => {
  let src = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) src = src.replaceAll(`'${from}'`, JSON.stringify(toUrl));
  return moduleUrl(src);
};

const gitModelUrl = await loadTs('../src/lib/git-panel-model.ts');
const statusViewUrl = await loadTs('../src/lib/agent-status-view.ts');
const draftsUrl = await loadTs('../src/lib/composer-drafts.ts');
const git = await import(gitModelUrl);
const statusView = await import(statusViewUrl);
const split = await import(await loadTs('../src/lib/preview-split.ts'));
const preview = await import(await loadTs('../src/lib/stage-preview.ts'));
const owner = await import(await loadTs('../src/lib/stage-preview-owner.ts', { './git-panel-model': gitModelUrl }));
const diff = await import(await loadTs('../src/lib/unified-diff-model.ts', { './git-panel-model': gitModelUrl }));
const targets = await import(await loadTs('../src/lib/agent-prompt-targets.ts', {
  './agent-status-view': statusViewUrl,
  './git-panel-model': gitModelUrl,
}));
const { composerDrafts } = await import(draftsUrl);
const { composerTargets, appendDraftBlock, planComposerDelivery } = await import(await loadTs('../src/lib/composer-targets.ts', {
  './composer-drafts': draftsUrl,
}));
const virtual = await import(await loadTs('../src/lib/virtual-list.ts'));

// ---- list / preview split ----

test('split: clamps so list and preview both keep 120px, and splits evenly when they cannot', () => {
  assert.equal(split.PREVIEW_PANE_MIN_PX, 120);
  assert.equal(split.clampPreviewSplit(0.05, 600), 0.2, 'list keeps 120 of 600px');
  assert.equal(split.clampPreviewSplit(0.95, 600), 0.8, 'preview keeps 120 of 600px');
  assert.equal(split.clampPreviewSplit(0.5, 600), 0.5);
  assert.equal(split.clampPreviewSplit(0.3, 200), 0.5, 'too short for two 120px panes');
  assert.equal(split.clampPreviewSplit(0.01), 0.1, 'unknown height: share range only');
  assert.equal(split.clampPreviewSplit(Number.NaN, 600), split.PREVIEW_SPLIT_DEFAULT);
  const total = 1000;
  assert.equal(split.splitFromDrag(0.42, 400, 300, total), 0.52, 'dragging 100px to the left of 1000px gives the list 0.1 more');
  assert.equal(split.splitFromDrag(0.42, 300, 5001, total), 0.12, 'drag past the right edge stops at the list minimum');
  assert.equal(split.splitFromDrag(0.42, 300, -2000, total), 0.88, 'drag past the left edge stops at the preview minimum');
});

test('split: persists the share, ignores junk, and survives a throwing storage', () => {
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, v) };
  assert.equal(split.readPreviewSplit(storage), split.PREVIEW_SPLIT_DEFAULT);
  assert.equal(split.writePreviewSplit(storage, 0.66), 0.66);
  assert.equal(data.get(split.PREVIEW_SPLIT_KEY), '0.66');
  assert.equal(split.readPreviewSplit(storage), 0.66);
  data.set(split.PREVIEW_SPLIT_KEY, 'abc');
  assert.equal(split.readPreviewSplit(storage), split.PREVIEW_SPLIT_DEFAULT);
  data.set(split.PREVIEW_SPLIT_KEY, '5');
  assert.equal(split.readPreviewSplit(storage), 0.9, 'out-of-range saved share is clamped');
  assert.equal(split.writePreviewSplit({ getItem: () => null, setItem: () => { throw new Error('full'); } }, 0.3), 0.3);
  assert.equal(split.readPreviewSplit(null), split.PREVIEW_SPLIT_DEFAULT);
});

test('hidden lists: each tab keeps its own choice, and junk reads as nothing hidden', () => {
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  assert.deepEqual(split.readHiddenLists(storage), []);
  const hidden = split.toggleHiddenList(storage, [], 'files');
  assert.deepEqual(split.readHiddenLists(storage), ['files']);
  assert.deepEqual(split.toggleHiddenList(storage, hidden, 'changes'), ['files', 'changes']);
  assert.deepEqual(split.toggleHiddenList(storage, split.readHiddenLists(storage), 'files'), ['changes']);
  for (const junk of ['{', '{"a":1}', 'null', '[1]']) {
    data.set(split.HIDDEN_LISTS_KEY, junk);
    assert.deepEqual(split.readHiddenLists(storage), [], junk);
  }
  assert.deepEqual(split.toggleHiddenList({ getItem: () => null, setItem: () => { throw new Error('full'); } }, [], 'files'), ['files']);
});

// ---- main-stage preview tabs ----

const diffPreview = {
  rootPath: 'C:\\repo',
  target: { kind: 'diff', cwd: 'C:\\repo', path: 'src/app.ts', staged: false, group: 'changes' },
};
const filePreview = { rootPath: 'C:\\repo', target: { kind: 'file', rootPath: 'C:\\repo', relativePath: 'README.md' } };

test('stage preview: encode / decode round-trips, rejects legacy paths and damaged data', () => {
  const encoded = preview.encodeStagePreview(diffPreview);
  assert.ok(encoded.startsWith(preview.STAGE_PREVIEW_PREFIX));
  assert.deepEqual(preview.decodeStagePreview(encoded), diffPreview);
  assert.deepEqual(preview.decodeStagePreview(preview.encodeStagePreview(filePreview)), filePreview);
  assert.equal(preview.decodeStagePreview('C:\\repo\\README.md'), null, 'a legacy file tab is not a preview');
  assert.equal(preview.decodeStagePreview(`${preview.STAGE_PREVIEW_PREFIX}{oops`), null);
  assert.equal(preview.decodeStagePreview(`${preview.STAGE_PREVIEW_PREFIX}{"k":"diff","r":"x","c":"","p":"a"}`), null);
  assert.equal(preview.decodeStagePreview(undefined), null);
  const odd = preview.decodeStagePreview(`${preview.STAGE_PREVIEW_PREFIX}{"k":"diff","r":"x","c":"x","p":"a","s":1,"g":"bogus"}`);
  assert.equal(odd.target.group, 'changes', 'unknown group falls back');
  assert.equal(odd.target.staged, true);
  const long = { ...filePreview, target: { ...filePreview.target, relativePath: 'a/'.repeat(600) } };
  assert.equal(preview.encodeStagePreview(long), null, 'never produces a filePath the persisted schema rejects');
});

test('stage preview: identity dedupes the same target across change groups and path spellings', () => {
  const same = { ...diffPreview, target: { ...diffPreview.target, cwd: 'c:/repo/', group: 'untracked' } };
  assert.equal(preview.stagePreviewIdentity(diffPreview), preview.stagePreviewIdentity(same));
  const fromElsewhere = { rootPath: 'c:/repo/', target: { ...diffPreview.target, cwd: 'C:\Users\dev\orchestrator' } };
  assert.equal(preview.stagePreviewIdentity(diffPreview), preview.stagePreviewIdentity(fromElsewhere), 'read from another cwd (subfolder, Orchestrator): same Git root + path is the same tab');
  const otherRepo = { ...diffPreview, rootPath: 'C:\repo-b' };
  assert.notEqual(preview.stagePreviewIdentity(diffPreview), preview.stagePreviewIdentity(otherRepo));
  const staged = { ...diffPreview, target: { ...diffPreview.target, staged: true } };
  assert.notEqual(preview.stagePreviewIdentity(diffPreview), preview.stagePreviewIdentity(staged), 'staged side is its own tab');
  assert.notEqual(preview.stagePreviewIdentity(diffPreview), preview.stagePreviewIdentity(filePreview));
  assert.equal(preview.stagePreviewTitle(diffPreview), 'app.ts · 差异');
  assert.equal(preview.stagePreviewTitle(filePreview), 'README.md');
});

test('stage preview: tabs are not PTYs, and the saved layout passes the strict workspace schema', () => {
  const win = { id: 'sw-1-1', type: 'file', title: 'app.ts · 差异', filePath: preview.encodeStagePreview(diffPreview), cwd: 'C:\\repo' };
  assert.equal(preview.isStagePreviewWindow(win), true);
  assert.equal(preview.stagePreviewKind(win), 'diff');
  assert.equal(preview.isPtyStageWindow(win), false);
  assert.equal(preview.isPtyStageWindow({ type: 'terminal' }), true);
  assert.equal(preview.isPtyStageWindow({ type: 'agent-session' }), false);
  assert.equal(preview.isStagePreviewWindow({ type: 'file', filePath: 'C:\\x.md' }), false);
  const parsed = workspaceStateSetSchema.safeParse({ version: 1, windows: [{ id: 'activity-default', type: 'activity', title: '工作区' }, win], activeWindowId: win.id });
  assert.equal(parsed.success, true, parsed.success ? '' : parsed.error.issues[0]?.message);
});

test('stage preview owner: never an internal Orchestrator folder, prefers the project holding the file', () => {
  const ORCH = 'C:\Users\dev\AppData\Roaming\AhaStudio\workstreams\ws-1\orchestrator';
  const base = { rootPath: 'C:\repo-a', projectFolders: ['C:\repo-b', 'C:\repo-a'], internalCwds: [ORCH] };
  assert.equal(owner.resolvePreviewOwner({ ...base, selectedCwd: ORCH }), 'C:\repo-a', 'opened from an Orchestrator tab: filed under repo-a, not the internal folder');
  assert.equal(owner.resolvePreviewOwner({ ...base, selectedCwd: 'C:\repo-b' }), 'C:\repo-a', 'opened while repo-b is shown: still repo-a');
  assert.equal(owner.resolvePreviewOwner({ ...base, selectedCwd: 'C:\repo-a' }), 'C:\repo-a');
  assert.equal(owner.resolvePreviewOwner({ ...base, rootPath: 'C:\repo-a\pkg', selectedCwd: 'C:\repo-a\pkg' }), 'C:\repo-a\pkg', 'a shown subfolder holding the file wins');
  assert.equal(owner.resolvePreviewOwner({ ...base, rootPath: 'C:\repo-a\pkg', selectedCwd: ORCH, projectFolders: ['C:\repo-a', 'C:\repo-a\pkg'] }), 'C:\repo-a\pkg', 'deepest project');
  assert.equal(owner.resolvePreviewOwner({ ...base, existingCwd: 'C:\repo-a', selectedCwd: 'C:\repo-b' }), 'C:\repo-a', 'an open tab keeps its folder');
  assert.equal(owner.resolvePreviewOwner({ ...base, existingCwd: ORCH, selectedCwd: ORCH }), 'C:\repo-a', 'a tab wrongly filed under the internal folder is repaired');
  const wt = 'C:\repo-a.aha-worktrees\fixer';
  assert.equal(owner.resolvePreviewOwner({ ...base, rootPath: wt, selectedCwd: ORCH }), wt, 'no project holds it: the repository itself');
  assert.equal(owner.resolvePreviewOwner({ ...base, rootPath: `${ORCH}\notes`, selectedCwd: ORCH, projectFolders: [ORCH] }), `${ORCH}\notes`, 'internal project folders are skipped');
});

// ---- prompt targets ----

const session = (over) => ({
  id: 'as-1', provider: 'claude', title: '修复登录', cwd: 'C:\\repo', model: null, effort: null, policy: 'workspace-write',
  network: false, orchestration: false, providerSessionId: 'p', status: 'idle', error: null, pendingQuestions: [], createdAt: 1, ...over,
});

test('targets: writability filters closed, handed-off and unresumable sessions', () => {
  assert.equal(targets.isSessionWritable(session({})), true);
  assert.equal(targets.isSessionWritable(session({ status: 'running' })), true);
  assert.equal(targets.isSessionWritable(session({ status: 'closed' })), false);
  assert.equal(targets.isSessionWritable(session({ handoff: { ptyId: 'local-x', at: 1 } })), false);
  assert.equal(targets.isSessionWritable(session({ status: 'suspended' })), true, 'resumes on the next message');
  assert.equal(targets.isSessionWritable(session({ status: 'failed', providerSessionId: null })), false);
  assert.equal(targets.isSessionWritable(null), false);
});

test('targets: collects project conversations and the managing Orchestrator, skipping others', () => {
  const sessions = [
    session({ id: 'as-1' }),
    session({ id: 'as-2', status: 'closed' }),
    session({ id: 'as-3', handoff: { ptyId: 'local-y', at: 1 } }),
    session({ id: 'as-orch', provider: 'codex', title: 'Orchestrator', cwd: 'C:\\home', sessionRole: 'orchestrator', workstreamId: 'ws-1', status: 'running' }),
    session({ id: 'as-elsewhere' }),
  ];
  const windows = [
    { id: 'w1', type: 'agent-session', workerId: 'as-1', title: '修复登录' },
    { id: 'w2', type: 'agent-session', workerId: 'as-2', title: '旧会话' },
    { id: 'w3', type: 'agent-session', workerId: 'as-3', title: '终端中' },
    { id: 'w4', type: 'agent-session', workerId: 'as-elsewhere', title: '别的项目' },
    { id: 'w5', type: 'terminal', title: '终端' },
  ];
  const base = {
    sessions, windows, folderWindowIds: new Set(['w1', 'w2', 'w3', 'w5']), workTabId: 'w1', folder: 'C:\\repo',
    workstream: { id: 'ws-1', repos: [{ rootPath: 'C:\\repo' }] }, orchestratorSessionId: 'as-orch',
  };
  const got = targets.collectSessionTargets(base);
  assert.deepEqual(got.map((t) => t.sessionId), ['as-orch', 'as-1']);
  const [orch, desk] = got;
  assert.equal(orch.role, 'orchestrator');
  assert.equal(orch.windowId, null, 'an Orchestrator without a tab is still a target');
  assert.equal(orch.running, true);
  assert.equal(targets.targetKindLabel(orch), '编排对话 · Codex');
  assert.equal(targets.targetKindLabel(desk), '桌面会话 · Claude Code');
  assert.equal(desk.isActive, true);

  const unrelated = targets.collectSessionTargets({ ...base, folder: 'D:\\other', workstream: { id: 'ws-1', repos: [{ rootPath: 'C:\\repo' }] }, folderWindowIds: new Set(), workTabId: null });
  assert.deepEqual(unrelated.map((t) => t.sessionId), [], 'an Orchestrator that manages neither the folder nor the tab in use is left out');
  const inUse = targets.collectSessionTargets({
    ...base, folder: 'D:\\other', folderWindowIds: new Set(['w9']), workTabId: 'w9',
    windows: [...windows, { id: 'w9', type: 'agent-session', workerId: 'as-orch', title: 'Orchestrator' }],
  });
  assert.deepEqual(inUse.map((t) => [t.sessionId, t.windowId, t.isActive]), [['as-orch', 'w9', true]], 'its open tab in use makes it a target');
  assert.deepEqual(targets.collectSessionTargets({ ...base, workstreamReadOnly: true }).map((t) => t.sessionId), ['as-1'], 'read-only Workstream snapshot');
  assert.deepEqual(targets.collectSessionTargets({ ...base, workstream: null }).map((t) => t.sessionId), ['as-1']);

  // The default Workstream binds no repos but owns every unclaimed folder (D1).
  const defaultWs = { id: 'ws-1', isDefault: true, repos: [] };
  assert.deepEqual(
    targets.collectSessionTargets({ ...base, folder: 'D:\any-project', workstream: defaultWs, folderWindowIds: new Set(), workTabId: null }).map((t) => t.sessionId),
    ['as-orch'],
    'default Workstream Orchestrator is offered in any shown project',
  );
  assert.deepEqual(
    targets.collectSessionTargets({ ...base, folder: undefined, workstream: defaultWs, folderWindowIds: new Set(), workTabId: null }).map((t) => t.sessionId),
    [],
    'but not without a project folder',
  );
  assert.deepEqual(
    targets.collectSessionTargets({ ...base, folder: 'D:\any-project', workstream: { id: 'ws-1', repos: [] }, folderWindowIds: new Set(), workTabId: null }).map((t) => t.sessionId),
    [],
    'a regular Workstream without that repo is still left out',
  );
});

const pty = (over) => ({
  kind: 'pty', key: `pty:${over.ptyId ?? 'local-a'}`, ptyId: 'local-a', windowId: 'wt', leafId: 'a', label: '终端', agentName: '',
  isAgent: false, isActive: false, status: null, ...over,
});
const sess = (over) => ({
  kind: 'session', key: `session:${over.sessionId}`, windowId: 'w', label: 's', agentName: 'Codex', isAgent: true, isActive: false,
  status: null, role: 'session', workstreamId: null, running: false, ...over,
});

test('targets: default priority — tab in use, Orchestrator, conversations, agent terminals, shell', () => {
  const shell = pty({ ptyId: 'local-s', isActive: true });
  const agentPty = pty({ ptyId: 'local-c', isAgent: true, agentName: 'Codex', cliId: 'codex' });
  const busyPty = pty({ ptyId: 'local-b', isAgent: true, status: { ptyId: 'local-b', state: 'working', unread: false } });
  const desk = sess({ sessionId: 'd1' });
  const running = sess({ sessionId: 'd2', running: true });
  const orch = sess({ sessionId: 'o', role: 'orchestrator' });
  const activeDesk = sess({ sessionId: 'd3', isActive: true });
  assert.equal(targets.pickDefaultTarget([shell, agentPty, desk, orch, activeDesk]).sessionId, 'd3');
  assert.equal(targets.pickDefaultTarget([shell, agentPty, desk, running, orch]).sessionId, 'o', 'an active shell does not win');
  assert.equal(targets.pickDefaultTarget([shell, agentPty, desk, running]).sessionId, 'd2');
  assert.equal(targets.pickDefaultTarget([shell, agentPty, desk]).sessionId, 'd1');
  assert.equal(targets.pickDefaultTarget([shell, agentPty, busyPty]).ptyId, 'local-b');
  assert.equal(targets.pickDefaultTarget([shell, agentPty]).ptyId, 'local-c');
  assert.equal(targets.pickDefaultTarget([pty({ ptyId: 'local-x' }), shell]).ptyId, 'local-s');
  assert.equal(targets.pickDefaultTarget([]), undefined);
  assert.equal(targets.pickDefaultTarget([shell, pty({ ptyId: 'local-q', isAgent: true, isActive: true })]).ptyId, 'local-q');
  assert.deepEqual(targets.sortPromptTargets([shell, agentPty, desk, orch]).map((t) => t.key), [orch.key, desk.key, agentPty.key, shell.key]);
  assert.equal(targets.targetKindLabel(agentPty), '终端 · Codex');
  assert.equal(targets.targetKindLabel(shell), 'Shell');
});

// ---- prompt framing ----

test('prompt: conversation message mirrors the PTY framing without paste markers', () => {
  const text = targets.formatSessionPrompt({ prompt: '  请看看这里\r\n ', filePath: 'src/app.ts', startLine: 3, endLine: 5, diffSnippet: '+a\n-b\n' });
  assert.equal(text, '[文件: src/app.ts#L3-L5]\n\n```diff\n+a\n-b\n```\n\n请看看这里');
  assert.equal(targets.formatSessionPrompt({ prompt: '', filePath: 'a.ts', startLine: 7, endLine: 7 }), '[文件: a.ts#L7]');
  assert.equal(targets.formatSessionPrompt({ prompt: 'x\u0007y', filePath: 'a.ts', startLine: 0 }), '[文件: a.ts]\n\nxy', 'controls stripped, bad line ignored');
  assert.ok(!targets.formatSessionPrompt({ prompt: 'hi', diffSnippet: '+x' }).includes('\x1b[200~'));
});

test('prompt: path is relative to the target cwd, and fitPromptParts guards each target size', () => {
  const ctx = { relativePath: 'src/app.ts', startLine: 1, endLine: 2, diffSnippet: '+one\n+two' };
  const inside = targets.preparePrompt({ target: sess({ sessionId: 's', cwd: 'C:\\repo' }), rootPath: 'C:\\repo', context: ctx, prompt: '看下' });
  assert.equal(inside.ok, true);
  assert.equal(inside.filePath, 'src/app.ts');
  assert.match(inside.text, /^\[文件: src\/app\.ts#L1-L2\]/);
  const outside = targets.preparePrompt({ target: sess({ sessionId: 's', cwd: 'D:\\else' }), rootPath: 'C:\\repo', context: ctx, prompt: '' });
  assert.equal(outside.filePath, 'C:\\repo\\src\\app.ts', 'absolute when the target works elsewhere');

  const bigSnippet = Array.from({ length: 3000 }, (_, i) => `+line ${i} ${'x'.repeat(20)}`).join('\n');
  const big = { ...ctx, diffSnippet: bigSnippet };
  const toPty = targets.preparePrompt({ target: pty({ cwd: 'C:\\repo', isAgent: true }), rootPath: 'C:\\repo', context: big, prompt: '' });
  const toSession = targets.preparePrompt({ target: sess({ sessionId: 's', cwd: 'C:\\repo' }), rootPath: 'C:\\repo', context: big, prompt: '' });
  assert.equal(toPty.truncated, true);
  assert.equal(toSession.truncated, true);
  assert.ok(statusView.utf8Bytes(toPty.diffSnippet) <= targets.PTY_PROMPT_MAX_BYTES);
  assert.ok(statusView.utf8Bytes(toSession.diffSnippet) <= targets.SESSION_PROMPT_MAX_BYTES);
  assert.ok(toSession.diffSnippet.length > toPty.diffSnippet.length, 'conversations take more context than a PTY paste');
  assert.ok(toPty.diffSnippet.endsWith('… (已截断)'));
  const fits = targets.preparePrompt({ target: sess({ sessionId: 's' }), rootPath: 'C:\\repo', context: ctx, prompt: '' });
  assert.equal(fits.truncated, false);
  const tooLong = targets.preparePrompt({ target: pty({}), rootPath: 'C:\\repo', context: ctx, prompt: '说'.repeat(4000) });
  assert.deepEqual(tooLong, { ok: false, error: '说明文字过长，请缩短后再发送' });
});

// ---- composer delivery ----

test('composer: shown composers append now, hidden ones on reveal, unmounted ones via the saved draft', () => {
  assert.equal(planComposerDelivery({ interactive: true, mounted: true }), 'append');
  assert.equal(planComposerDelivery({ interactive: false, mounted: true }), 'queue');
  assert.equal(planComposerDelivery({ interactive: false, mounted: false }), 'draft');
  assert.equal(appendDraftBlock('', 'B'), 'B');
  assert.equal(appendDraftBlock('A  \n', 'B'), 'A\n\nB');

  const log = [];
  const target = { append: (t) => log.push(['append', t]), appendBlock: (t) => log.push(['block', t]), pulse: () => log.push(['pulse']) };
  const off = composerTargets.register('win-1', target, 'as-live');
  assert.equal(composerTargets.deliver('as-live', 'CTX'), 'append');
  assert.deepEqual(log.splice(0), [['block', 'CTX'], ['pulse']]);
  off();

  const unmount = composerTargets.markMounted('as-live');
  assert.equal(composerTargets.deliver('as-live', 'LATER'), 'queue', 'retained hidden view: never touch its local draft');
  const off2 = composerTargets.register('win-1', target, 'as-live');
  assert.deepEqual(log.splice(0), [['block', 'LATER'], ['pulse']], 'delivered once shown');
  off2();
  unmount();

  composerDrafts.set('as-cold', { text: '已有草稿' });
  assert.equal(composerTargets.deliver('as-cold', 'CTX'), 'draft');
  assert.equal(composerDrafts.get('as-cold').text, '已有草稿\n\nCTX');
  const off3 = composerTargets.register('win-2', target, 'as-cold');
  assert.deepEqual(log.splice(0), [['pulse']], 'the draft already holds the text; the view only glows');
  off3();
  composerTargets.pulse('as-none');
  const off4 = composerTargets.register('win-3', target, 'as-none');
  assert.deepEqual(log.splice(0), [['pulse']], 'a send pulse waits for the conversation to be shown');
  off4();
  assert.equal(composerTargets.get('win-3'), undefined);
});

// ---- unified diff model ----

const SAMPLE = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old',
  '+new',
  'diff --git a/docs/b.md b/docs/b.md',
  '--- a/docs/b.md',
  '+++ b/docs/b.md',
  '@@ -3 +3,2 @@',
  ' line',
  '+added',
].join('\n');

test('diff model: header modes, raw fallback and truncation', () => {
  const dropped = diff.diffDisplayRows(SAMPLE, { headers: 'drop' });
  assert.equal(dropped.raw, false);
  assert.deepEqual(dropped.rows.map((r) => r.kind), ['hunk', 'context', 'del', 'add', 'hunk', 'context', 'add']);
  const compact = diff.diffDisplayRows(SAMPLE, { headers: 'compact' });
  assert.deepEqual(compact.rows.filter((r) => r.kind === 'file').map((r) => r.text), ['src/a.ts', 'docs/b.md']);
  assert.equal(compact.rows.some((r) => r.kind === 'meta'), false);
  assert.equal(diff.diffDisplayRows(SAMPLE, { headers: 'keep' }).rows.filter((r) => r.kind === 'meta').length, 5);

  const raw = diff.diffDisplayRows('a\r\nb\n', { change: 'add' });
  assert.equal(raw.raw, true);
  assert.deepEqual(raw.rows, [
    { kind: 'add', text: 'a', oldLine: null, newLine: 1 },
    { kind: 'add', text: 'b', oldLine: null, newLine: 2 },
  ]);
  assert.deepEqual(diff.diffDisplayRows('x', { change: 'delete' }).rows[0], { kind: 'del', text: 'x', oldLine: 1, newLine: null });
  assert.equal(diff.diffDisplayRows('x').rows[0].kind, 'context');
  assert.deepEqual(diff.diffDisplayRows('   ').rows, [], 'blank payload shows nothing');
  const cut = diff.diffDisplayRows(SAMPLE, { headers: 'drop', maxRows: 3 });
  assert.equal(cut.rows.length, 3);
  assert.equal(cut.total, 7);
});

test('diff model: file segments pick each file language source; sizer keeps widths', () => {
  const rows = diff.diffDisplayRows(SAMPLE, { headers: 'compact' }).rows;
  assert.deepEqual(diff.diffFileSegments(rows).map(({ start, end, path }) => [start, end, path]), [[0, 5, 'src/a.ts'], [5, 9, 'docs/b.md']]);
  const single = diff.diffDisplayRows(SAMPLE, { headers: 'drop' }).rows;
  assert.deepEqual(diff.diffFileSegments(single, 'x.py'), [{ start: 0, end: single.length, path: 'x.py' }]);
  assert.deepEqual(diff.diffFileSegments([]), []);
  assert.equal(diff.filePathFromDiffHeader('diff --git a/old name.ts b/new name.ts'), 'new name.ts');
  assert.equal(diff.filePathFromDiffHeader('@@ -1 +1 @@'), null);
  const sizer = diff.diffSizer(single);
  assert.equal(sizer.newLine, 4);
  assert.equal(sizer.oldLine, 3);
  assert.equal(sizer.text, '@@ -1,2 +1,2 @@');
});

test('diff model: line picking toggles, extends with Shift, and clamps to shown rows', () => {
  let sel = diff.nextLineSelection(null, 4, false);
  assert.deepEqual(sel, { anchor: 4, focus: 4 });
  assert.equal(diff.nextLineSelection(sel, 4, false), null, 'clicking the picked row again clears');
  sel = diff.nextLineSelection(sel, 9, true);
  assert.deepEqual(sel, { anchor: 4, focus: 9 });
  assert.deepEqual(diff.nextLineSelection(sel, 1, true), { anchor: 4, focus: 1 }, 'extends upwards from the same anchor');
  assert.deepEqual(diff.nextLineSelection(null, 2, true), { anchor: 2, focus: 2 }, 'Shift without an anchor starts one');
  assert.equal(diff.nextLineSelection(sel, -1, false), sel, 'outside the rows changes nothing');
  assert.deepEqual(virtual.selectionBounds({ anchor: 4, focus: 1 }, 10), { lo: 1, hi: 4 });
  assert.deepEqual(virtual.selectionBounds({ anchor: 2, focus: 50 }, 10), { lo: 2, hi: 9 }, 'clamped to shown rows');
  const rows = diff.diffDisplayRows(SAMPLE, { headers: 'drop' }).rows;
  assert.equal(diff.isPickableRow(rows[0]), false, 'a hunk header row has no pickable line number');
  assert.equal(diff.isPickableRow({ kind: 'file', text: 'diff --git a/x b/x', oldLine: null, newLine: null }), false);
  assert.equal(diff.isPickableRow(rows[2]), true);
  const snippet = statusView.buildDiffSnippet(rows, 1, 3);
  assert.equal(snippet.snippet, ' keep\n-old\n+new');
  assert.deepEqual([snippet.startLine, snippet.endLine], [1, 2]);
  assert.equal(diff.DIFF_LINE_HEIGHT, 18);
  assert.ok(diff.DIFF_VIRTUALIZE_MIN >= 200);
});

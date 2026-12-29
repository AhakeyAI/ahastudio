import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { resolveTerminalLinkPath } from '../dist-electron/ipc/shell-pty.js';

const dir = mkdtempSync(join(tmpdir(), 'aha-orca-transcript-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function bundleEntry(name, contents) {
  const outfile = join(dir, `${name}.cjs`);
  await build({
    stdin: {
      contents,
      resolveDir: repoRoot,
      loader: 'tsx',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    logLevel: 'silent',
  });
  const mod = await import(pathToFileURL(outfile).href);
  return mod.default ?? mod;
}

const helpers = await bundleEntry(
  'helpers',
  `
    export * from './src/lib/shared/native-chat/native-chat-text-reveal.ts';
    export * from './src/lib/shared/native-chat/native-chat-reply-reveals.ts';
    export * from './src/lib/session-turn-model.ts';
    export * from './src/lib/session-work-log-model.ts';
    export * from './src/lib/session-file-link-checker.ts';
    export { parseUnifiedDiff } from './src/lib/git-panel-model.ts';
    export { formatRelativeTime } from './src/lib/worker-timeline-model.ts';
    export { diffDisplayRows, dropPureAddHunkRows } from './src/lib/unified-diff-model.ts';
    export { mayContainWorkspaceFileLink, splitMarkdownBlocks } from './src/lib/markdown-blocks.ts';
    export { createCodeHighlightCache } from './src/lib/code-syntax-highlight-client.ts';
    export { shouldVirtualizeTurns } from './src/lib/virtual-list.ts';
    export { resolveSessionLinkTarget } from './src/components/agent-session/SessionMarkdown.tsx';
  `,
);

const ui = await bundleEntry(
  'ui',
  `
    import { createElement } from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { SessionMarkdown } from './src/components/agent-session/SessionMarkdown.tsx';
    import { SessionEmptyState } from './src/components/agent-session/SessionEmptyState.tsx';
    import { WorkGroup, WorkItemRow, WorkLogRow, SessionNoticeRow } from './src/components/agent-session/SessionWorkLog.tsx';
    import { TurnView } from './src/components/agent-session/SessionTurnView.tsx';
    import { AgentSessionContext } from './src/components/agent-session/session-context.ts';
    import { SessionDisclosureContext, createSessionDisclosureStore } from './src/components/agent-session/session-disclosure-store.tsx';

    export { createSessionDisclosureStore };

    export const renderMarkdown = (props) => renderToStaticMarkup(createElement(SessionMarkdown, props));
    export const renderMarkdownWithDisclosures = (props, openKeys = []) => {
      const openSet = new Set(openKeys);
      const store = { read: (k) => (openSet.has(k) ? true : undefined), write: () => {} };
      return renderToStaticMarkup(
        createElement(
          SessionDisclosureContext.Provider,
          { value: store },
          createElement(SessionMarkdown, props),
        ),
      );
    };
    export const renderEmptyState = (props) => renderToStaticMarkup(createElement(SessionEmptyState, props));
    export const renderWorkGroup = (props) => renderToStaticMarkup(createElement(WorkGroup, props));
    export const renderWorkItem = (props) => renderToStaticMarkup(createElement(WorkItemRow, props));
    export const renderWorkLogRow = (props) => renderToStaticMarkup(createElement(WorkLogRow, props));
    export const renderNotice = (props) => renderToStaticMarkup(createElement(SessionNoticeRow, props));
    export const renderTurn = (props, options = {}) => {
      const openKeys = new Set(options.openKeys ?? []);
      const store = { read: (k) => (openKeys.has(k) ? true : undefined), write: () => {} };
      return renderToStaticMarkup(
        createElement(
          AgentSessionContext.Provider,
          { value: { cwd: options.cwd ?? 'C:/repo', appearance: 'light', ...(options.editMessage ? { editMessage: options.editMessage } : {}) } },
          createElement(
            SessionDisclosureContext.Provider,
            { value: store },
            createElement(TurnView, props),
          ),
        ),
      );
    };
  `,
);

test('paced text reveal respects CJK char & English word boundaries, reduced motion, and hidden-window deadline fallback', async () => {
  assert.equal(helpers.isSpacelessScriptChar('中'), true);
  assert.equal(helpers.isSpacelessScriptChar('a'), false);

  // English partial word is held until boundary when more text is pending; CJK advances per character.
  assert.equal(helpers.pacedTextEnd('hello world', 3, true), 5);
  assert.equal(helpers.pacedTextEnd('streaming', 4, true), 0, 'incomplete trailing English word held back');
  assert.equal(helpers.pacedTextEnd('你好世界', 2, true), 2, 'CJK advances cleanly by character');

  // Arrival pacing and reduced-motion immediate completion.
  let state = helpers.startNativeChatTextReveal('你好世界', true, undefined, true, 0, 200);
  assert.equal(state.shown, 0);
  state = helpers.advanceNativeChatText(state, 100, 200);
  assert.equal(state.shown, 2);
  state = helpers.advanceNativeChatText(state, 200, 200);
  assert.equal(state.shown, 4);

  const reduced = helpers.receiveNativeChatText(
    { source: 'abc', shown: 0, arrivals: [{ from: 0, to: 3, at: 0 }] },
    'abcdef',
    true,
    true,
    10,
    200,
  );
  assert.equal(reduced.shown, 6, 'prefers-reduced-motion shows full text immediately');

  // Non-prefix text replacement snaps immediately instead of getting stuck.
  const replaced = helpers.arriveNativeChatText({ source: 'hello', shown: 2, arrivals: [] }, 'other', 50);
  assert.equal(replaced.shown, 5);

  // Hidden-window fallback: rAF never fires, yet the deadline timer still finishes the reveal.
  let now = 0;
  let current = helpers.startNativeChatTextReveal('测试回退', true, undefined, true, now, 30);
  const steps = [];
  const cancel = helpers.playNativeChatTextReveal(
    () => current,
    (next) => {
      current = next;
      steps.push(next.shown);
    },
    {
      now: () => now,
      request: () => 1, // Simulates background/hidden window where rAF never calls back.
      cancel: () => {},
    },
    30,
  );
  now = 40;
  await new Promise((resolve) => setTimeout(resolve, 60));
  cancel();
  assert.equal(current.shown, 4, 'deadline timer catches up when rAF stops');
  assert.ok(steps.at(-1) === 4);

  // Word-fade tokenizer matches CJK chars, whitespace, and English words.
  assert.deepEqual(
    helpers.markdownWordTokens('修复 auth bug').map((t) => t.value),
    ['修', '复', ' ', 'auth', ' ', 'bug'],
  );
});

test('reply reveal tracker skips loaded history, remembers progress across remount, and paces fresh sessions', () => {
  // Opening a session with pre-existing history does not animate existing rows.
  const historyTracker = helpers.createNativeChatReplyRevealTracker();
  const initialReveals = helpers.trackNativeChatReplyRows(
    historyTracker,
    ['t1:m1', 't2:m2'],
    new Set(['t1:m1', 't2:m2']),
    true,
  );
  assert.equal(initialReveals.begun.size, 0);
  const loadedStart = helpers.startNativeChatTextReveal('historical text', false, undefined, false, 0);
  assert.equal(loadedStart.shown, 'historical text'.length);

  // A new reply arriving after load IS marked begun.
  helpers.trackNativeChatReplyRows(
    historyTracker,
    ['t1:m1', 't2:m2', 't3:m3'],
    new Set(['t1:m1', 't2:m2', 't3:m3']),
    true,
  );
  assert.equal(initialReveals.begun.has('t3:m3'), true);

  // Remounting with remembered progress resumes without replaying from 0.
  const remembered = { source: 'hello world', shown: 6, arrivals: [{ from: 0, to: 11, at: 0 }] };
  const resumed = helpers.startNativeChatTextReveal('hello world', true, remembered, true, 100, 350);
  assert.ok(resumed.shown >= 6);

  // A brand-new empty session primed at load paces its very first streaming reply.
  const freshTracker = helpers.createNativeChatReplyRevealTracker();
  helpers.trackNativeChatReplyRows(freshTracker, [], new Set(), true);
  const freshReveals = helpers.trackNativeChatReplyRows(freshTracker, ['t1:m1'], new Set(['t1:m1']), true);
  assert.equal(freshReveals.begun.has('t1:m1'), true);
});

test('turn status, live activity, reasoning disclosure keys, and turn folding protect pending approvals and unexplained failures', () => {
  assert.equal(
    helpers.describeTurnStatus({ status: 'running', startedAt: 0, completedAt: null }, 65).label,
    'Working 1m 05s',
  );
  assert.equal(
    helpers.describeTurnStatus({ status: 'running', startedAt: 0, completedAt: null, commandKind: 'compact' }, 4).label,
    'Compacting context 4s',
  );
  assert.equal(
    helpers.describeTurnStatus({ status: 'completed', startedAt: 1_000, completedAt: 15_400 }, 0).label,
    'Worked 14s',
  );
  assert.equal(
    helpers.describeTurnStatus({ status: 'interrupted', startedAt: 1_000, completedAt: 6_000 }, 0).label,
    'Interrupted · 5s',
  );
  assert.equal(
    helpers.describeTurnStatus({ status: 'failed', startedAt: 1_000, completedAt: 9_000 }, 0).label,
    'Failed · 8s',
  );

  // Reasoning headlines & turn-scoped disclosure keys.
  assert.equal(
    helpers.describeReasoningHeadline({ status: 'running', startedAt: 1000, completedAt: null }, { turnRunning: true }),
    'Thinking',
  );
  assert.equal(
    helpers.describeReasoningHeadline({ status: 'completed', startedAt: 1000, completedAt: 4200 }, { turnRunning: false }),
    'Thought for 3s',
  );
  assert.equal(
    helpers.describeReasoningHeadline({ status: 'completed', startedAt: null, completedAt: null }, { turnRunning: false }),
    'Thought',
  );
  assert.notEqual(
    helpers.reasoningDisclosureKey('d1#1', 'r1'),
    helpers.reasoningDisclosureKey('d1#2', 'r1'),
    'disclosure keys stay scoped per turn when later turns reuse item ids',
  );

  // Live reasoning at tail (ignoring trailing info notice) vs pending approval suppression.
  const runningReasoningTurn = {
    status: 'running',
    items: [
      { id: 'c1', kind: 'command', status: 'completed', command: 'ls', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1, completedAt: 2 },
      { id: 'r1', kind: 'reasoning', status: 'running', summary: '先检查依赖', text: '', startedAt: 3, completedAt: null },
      { id: 'n1', kind: 'notice', level: 'info', text: '心跳正常', startedAt: 4, completedAt: 4 },
    ],
  };
  const liveActivity = helpers.describeTurnActivity(runningReasoningTurn);
  assert.equal(liveActivity.label, 'Thinking');
  assert.equal(liveActivity.reasoning.item.id, 'r1');
  assert.equal(liveActivity.reasoning.markdown, '先检查依赖');
  assert.equal(helpers.describeTurnActivity(runningReasoningTurn, { stopping: true }).label, 'Stopping…');
  assert.equal(helpers.describeTurnActivity(runningReasoningTurn, { stopping: true }).reasoning, null);

  const pendingApprovalTurn = {
    status: 'running',
    items: [
      { id: 'a1', kind: 'approval', approvalId: 'ap1', method: 'exec', tool: 'shell', input: 'rm -rf', reason: null, status: 'pending', resolution: null, startedAt: 1, completedAt: null },
    ],
  };
  assert.equal(helpers.describeTurnActivity(pendingApprovalTurn), null, 'pending approval suppresses working spinner');

  // Settled turn folding: keeps final answer, plans, settlements, warnings/errors, pending approvals; folds intermediate steps.
  const settledTurn = {
    status: 'completed',
    items: [
      { id: 'r1', kind: 'reasoning', status: 'completed', summary: 'plan', text: '', startedAt: 1, completedAt: 2 },
      { id: 'c1', kind: 'command', status: 'completed', command: 'rg foo src', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 50, startedAt: 2, completedAt: 3 },
      { id: 'm_pre', kind: 'message', status: 'completed', role: 'assistant', text: '我先查一下。', startedAt: 3, completedAt: 4 },
      { id: 'c2', kind: 'command', status: 'completed', command: 'npm test', cwd: null, output: 'ok', outputTruncated: false, exitCode: 0, durationMs: 200, startedAt: 4, completedAt: 5 },
      { id: 'f1', kind: 'file_change', status: 'completed', files: [{ path: 'src/a.ts', change: 'update', movePath: null, diff: '@@ -1 +1 @@\n-a\n+b', added: 1, removed: 1, truncated: false }], startedAt: 5, completedAt: 6 },
      { id: 'w1', kind: 'notice', level: 'warning', text: '上下文接近上限', startedAt: 6, completedAt: 6 },
      { id: 'p1', kind: 'plan', status: 'completed', explanation: null, steps: [{ step: '修复', status: 'completed' }], text: '', startedAt: 6, completedAt: 6 },
      { id: 'm_final', kind: 'message', status: 'completed', role: 'assistant', text: '已完成修改并通过测试。', startedAt: 7, completedAt: 8 },
      { id: 's1', kind: 'settlement', settlement: 'report_done', stopReason: null, outcome: 'completed', verdict: 'approve', findings: [], summary: 'ok', diff: null, diffSource: null, startedAt: 8, completedAt: 8 },
    ],
  };
  const fold = helpers.planTurnFold(settledTurn, { hasChangesCard: true });
  assert.equal(fold.foldable, true);
  assert.equal(fold.foldedItemIds.has('r1'), true);
  assert.equal(fold.foldedItemIds.has('c1'), true);
  assert.equal(fold.foldedItemIds.has('m_pre'), true);
  assert.equal(fold.foldedItemIds.has('c2'), true);
  assert.equal(fold.foldedItemIds.has('f1'), true, 'covered by TurnChangesCard');
  assert.equal(fold.foldedItemIds.has('w1'), false, 'warning stays visible');
  assert.equal(fold.foldedItemIds.has('p1'), false, 'plan stays visible');
  assert.equal(fold.foldedItemIds.has('m_final'), false, 'final answer stays visible');
  assert.equal(fold.foldedItemIds.has('s1'), false, 'Worker settlement stays visible');
  const kept = helpers.planTurnFold(settledTurn, { hasChangesCard: true, keepItem: (item) => item.id === 'c2' });
  assert.equal(kept.foldedItemIds.has('c2'), false, 'keepItem keeps a step in view');
  assert.equal(kept.foldedItemIds.has('c1'), true);

  // Unexplained failure MUST NOT be folded when there is no final prose or settlement.
  const unexplainedFailureTurn = {
    status: 'failed',
    items: [
      { id: 'c_ok', kind: 'command', status: 'completed', command: 'git status', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1, completedAt: 2 },
      { id: 'c_fail', kind: 'command', status: 'failed', command: 'npm test', cwd: null, output: 'FAIL', outputTruncated: false, exitCode: 1, durationMs: 50, startedAt: 2, completedAt: 3 },
      { id: 'a_pending', kind: 'approval', approvalId: 'ap2', method: 'exec', tool: 'shell', input: 'x', reason: null, status: 'pending', resolution: null, startedAt: 3, completedAt: null },
    ],
  };
  const failFold = helpers.planTurnFold(unexplainedFailureTurn, { hasChangesCard: false });
  assert.equal(failFold.foldedItemIds.has('c_ok'), true);
  assert.equal(failFold.foldedItemIds.has('c_fail'), false, 'unexplained failed command is never hidden');
  assert.equal(failFold.foldedItemIds.has('a_pending'), false, 'pending approval is never hidden');
});

test('semantic Chinese work-log sentences, file target extraction, outcome badges, and lazy detail mounting', () => {
  const items = [
    { id: 'r1', kind: 'reasoning', status: 'completed', summary: 'x', text: '', startedAt: 1, completedAt: 2 },
    { id: 'c1', kind: 'command', status: 'completed', command: 'bash -lc "cat src/auth/refresh.ts"', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 20, startedAt: 2, completedAt: 3 },
    { id: 'c2', kind: 'command', status: 'completed', command: 'bash -lc "rg -n token src"', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 20, startedAt: 3, completedAt: 4 },
    { id: 'c3', kind: 'command', status: 'failed', command: 'npm test', cwd: null, output: 'fail', outputTruncated: false, exitCode: 1, durationMs: 100, startedAt: 4, completedAt: 5 },
    { id: 't1', kind: 'tool_call', status: 'declined', toolType: 'mcp', server: 'aha', tool: 'read_board', args: '{}', progress: null, output: '', error: null, durationMs: 10, startedAt: 5, completedAt: 6 },
  ];

  assert.equal(helpers.extractReadCommandFilePath('cat src/auth/refresh.ts'), 'src/auth/refresh.ts');
  assert.equal(helpers.extractReadCommandFilePath('cat src/auth/refresh.ts | grep token'), null, 'piped commands are not misclassified as simple reads');
  assert.deepEqual(helpers.extractWorkItemFileTarget(items[1]), {
    path: 'src/auth/refresh.ts',
    label: 'src/auth/refresh.ts',
    openable: true,
  });

  const summary = helpers.summarizeWorkRun(items, { live: false });
  assert.equal(summary.sentence, 'thought 1 time, read 1 file, 1 search, ran 1 command, 1 integration call');
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.declinedCount, 1);
  assert.equal(summary.succeeded, false);
  assert.equal(summary.icon, 'wrench');

  const liveSummary = helpers.summarizeWorkRun(items.slice(1, 3), { live: true });
  assert.equal(liveSummary.sentence, 'reading 1 file, searching');
  assert.equal(liveSummary.latestPreview, 'rg -n token src');

  // Lone settled shell command shows its unwrapped command directly.
  assert.equal(helpers.formatWorkRunSentence([items[3]], { live: false }), 'npm test');

  // Code fence language labels.
  assert.equal(helpers.codeFenceLanguageLabel('ts'), 'TypeScript');
  assert.equal(helpers.codeFenceLanguageLabel('pwsh'), 'PowerShell');
  assert.equal(helpers.codeFenceLanguageLabel('text'), '纯文本');
  assert.equal(helpers.codeFenceLanguageLabel(''), '代码');

  // Inline diff detection + lazy args formatting.
  assert.ok(helpers.extractInlineDiffFromText('@@ -1,2 +1,2 @@\n-old\n+new'));
  assert.equal(helpers.formatLazyToolArgs('{"a":1,"b":"x","c":{"d":2}}'), 'a: 1\nb: x\nc:\n  {\n    "d": 2\n  }');
  assert.equal(helpers.formatLazyToolArgs('[1,2]'), '[\n  1,\n  2\n]');

  // WorkGroup renders the iconless Factory `Explored` line, and collapsed WorkLogRow is strictly lazy.
  const groupHtml = ui.renderWorkGroup({
    block: { type: 'group', id: 'group:r1', items, running: false, durationMs: 1_500 },
    turnKey: 'd1#1',
  });
  assert.match(groupHtml, /<span class="asv-group-prefix">Ran<\/span><span class="asv-group-rest"> 1 command and 1 tool call, explored 1 file, 1 search and thought 1 time<\/span>/);
  assert.doesNotMatch(groupHtml, /asv-row-icon|asv-run-ok|asv-row-time|<svg/, 'Explored line has no icon, check, duration, or chevron');
  assert.doesNotMatch(groupHtml, /asv-group-body/, 'collapsed WorkGroup mounts no member DOM');

  let detailEvaluations = 0;
  const lazyHtml = ui.renderWorkLogRow({
    icon: null,
    label: '行标题',
    hasDetail: true,
    renderDetail: () => {
      detailEvaluations += 1;
      return '详细内容';
    },
  });
  assert.equal(detailEvaluations, 0, 'collapsed WorkLogRow must not evaluate lazy detail');
  assert.doesNotMatch(lazyHtml, /详细内容/);

  // Read lines open their file; deleted files get no open arrow.
  const readCmdHtml = ui.renderWorkItem({ item: items[1], turnKey: 'd1#1' });
  assert.match(readCmdHtml, />Read<\/span>/);
  assert.match(readCmdHtml, /class="asv-explore-target is-link"[^>]*>src\/auth\/refresh\.ts</);
  const deletedHtml = ui.renderWorkItem({
    item: {
      id: 'fc-del', kind: 'file_change', status: 'completed',
      files: [{ path: 'old.ts', change: 'delete', movePath: null, diff: '-x', added: 0, removed: 1, truncated: false }],
      startedAt: 1, completedAt: 2,
    },
  });
  assert.match(deletedHtml, />Delete file<\/span>/);
  assert.doesNotMatch(deletedHtml, /asv-row-open/);
});

test('Markdown supports double-tilde strikethrough, inline clickable workspace file paths, word fade, code wrap, and batched path checking', async () => {
  const existingFiles = new Set(['src/auth/refresh.ts', 'package.json']);
  const html = ui.renderMarkdown({
    text: [
      '耗时约 1~2 秒，~~旧逻辑~~ 已移除。',
      '',
      '查看 src/auth/refresh.ts:18，以及 `package.json` 和不存在的 src/missing/file.ts。',
      '',
      '[本地文件](file:///C:/repo/src/auth/refresh.ts#L12)',
      '',
      '```ts',
      'export const x = 1;',
      '```',
    ].join('\n'),
    linkifyFilePaths: true,
    fileLinkExists: (link) => existingFiles.has(link.pathText),
    fadeWords: true,
    rowKey: 'd1#1:m1',
  });

  assert.doesNotMatch(html, /<del>[^<]*2/, 'single tilde numeric ranges stay plain text');
  assert.match(html, /<del>[\s\S]*旧[\s\S]*逻[\s\S]*辑[\s\S]*<\/del>/, 'double tilde strikethrough still works');
  assert.doesNotMatch(html, /<span data-word-group="">\s*<\/span>/, 'whitespace-only text nodes are not wrapped in word-fade spans');
  assert.match(html, /<a class="asv-md-link" data-file-link="true"[^>]*title="src\/auth\/refresh\.ts:18"[^>]*>src\/auth\/refresh\.ts:18<\/a>/);
  assert.match(html, /<a class="asv-md-link" data-file-link="true"[^>]*title="package\.json"[^>]*><code>package\.json<\/code><\/a>/);
  assert.doesNotMatch(html, /title="src\/missing\/file\.ts"/, 'non-existent workspace paths stay plain text');
  assert.match(html, /<a class="asv-md-link" data-file-link="true"[^>]*title="C:\/repo\/src\/auth\/refresh\.ts:12"[^>]*>本地文件<\/a>/);
  assert.doesNotMatch(html, /\shref=/, 'no rendered anchor emits href');
  assert.match(html, /data-word-group=""/);
  assert.match(html, /data-word=""/);
  assert.match(html, /<span class="asv-code-lang" title="ts">TypeScript<\/span>/);
  assert.match(html, /aria-label="自动换行"/);

  // Without fadeWords, no word-fade span wrappers are added and double-tilde renders cleanly.
  const staticHtml = ui.renderMarkdown({ text: '普通文本 1~2 ~~删除~~ hello', fadeWords: false });
  assert.doesNotMatch(staticHtml, /data-word/);
  assert.match(staticHtml, /1~2 <del>删除<\/del>/);

  // Word fade inside tables and lists never wraps inter-element whitespace newlines in <span>.
  const tableFadeHtml = ui.renderMarkdown({
    text: '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- item one\n- item two',
    fadeWords: true,
  });
  assert.doesNotMatch(tableFadeHtml, /<(table|thead|tbody|tr|ul|ol)>\s*<span data-word-group="">/);

  // Microtask-batched workspace file checker coalesces multiple paths into one checkPaths IPC call.
  const batches = [];
  const checker = helpers.createSessionFileLinkChecker('C:/repo', async ({ cwd, paths }) => {
    batches.push({ cwd, paths: [...paths] });
    return {
      ok: true,
      existing: Object.fromEntries(
        paths.filter((p) => existingFiles.has(p)).map((p) => [p, { path: `${cwd}/${p}`, isDirectory: false }]),
      ),
    };
  });
  const watcher = checker.watch();
  let notifications = 0;
  const unsub = watcher.subscribe(() => { notifications += 1; });
  assert.equal(watcher.getSnapshot().check({ pathText: 'src/auth/refresh.ts', line: 18, column: null, startIndex: 0, endIndex: 22, displayText: 'src/auth/refresh.ts:18' }), false);
  assert.equal(watcher.getSnapshot().check({ pathText: 'src/missing.ts', line: null, column: null, startIndex: 0, endIndex: 14, displayText: 'src/missing.ts' }), false);
  assert.equal(watcher.getSnapshot().check({ pathText: '\\\\server\\share\\x.ts', line: null, column: null, startIndex: 0, endIndex: 19, displayText: '\\\\server\\share\\x.ts' }), false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(batches.length, 1, 'same-tick checks coalesce into a single IPC batch');
  assert.deepEqual(batches[0].paths.sort(), ['src/auth/refresh.ts', 'src/missing.ts']);
  assert.equal(notifications, 1);
  assert.equal(watcher.getSnapshot().check({ pathText: 'src/auth/refresh.ts', line: 18, column: null, startIndex: 0, endIndex: 22, displayText: 'src/auth/refresh.ts:18' }), true);
  unsub();
});

test('SessionEmptyState has no hardcoded Codex copy and TurnView renders live reasoning, collapsed turns, and unexplained failures', () => {
  for (const policy of ['read-only', 'workspace-write', 'full-auto']) {
    const html = ui.renderEmptyState({ folder: 'repo', policy, onPick: () => {} });
    assert.doesNotMatch(html, /Codex/i, `policy ${policy} stays protocol-agnostic`);
  }

  // Running turn with live tail reasoning + streaming assistant text: hides duplicate reasoning row and hides assistant action bar.
  const runningHtml = ui.renderTurn({
    turn: {
      key: 'd1#1', dispatchId: 'd1', turnId: 't1', generation: 1, prompt: '帮我分析问题',
      startedAt: Date.now() - 5_000, completedAt: null, status: 'running', stopReason: null, usage: null, error: null,
      items: [
        { id: 'm1', kind: 'message', status: 'running', role: 'assistant', text: '正在分析…', startedAt: 1, completedAt: null },
        { id: 'r1', kind: 'reasoning', status: 'running', summary: '排查登录流程', text: '', startedAt: 2, completedAt: null },
      ],
    },
  });
  assert.doesNotMatch(runningHtml, /data-asv-turn-status|asv-turn-bar/, 'no top turn status bar');
  assert.match(runningHtml, /data-asv-turn-activity="true"/);
  assert.doesNotMatch(runningHtml, /asv-turn-time/, 'running turns have no relative timestamp');
  assert.match(runningHtml, /Thinking/);
  assert.doesNotMatch(runningHtml, /排查登录流程/, 'closed reasoning body is lazily omitted');
  assert.doesNotMatch(runningHtml, /asv-assistant-foot/, 'assistant actions stay hidden while streaming/running');

  // Opening the live reasoning disclosure mounts the bounded faint reasoning body.
  const runningOpenReasoningHtml = ui.renderTurn(
    {
      turn: {
        key: 'd1#1', dispatchId: 'd1', turnId: 't1', generation: 1, prompt: '帮我分析问题',
        startedAt: Date.now() - 5_000, completedAt: null, status: 'running', stopReason: null, usage: null, error: null,
        items: [
          { id: 'r1', kind: 'reasoning', status: 'running', summary: '排查登录流程', text: '', startedAt: 2, completedAt: null },
        ],
      },
    },
    { openKeys: ['reasoning:d1#1:r1'] },
  );
  assert.match(runningOpenReasoningHtml, /class="asv-reasoning-body" data-asv-tone="faint"/);
  assert.match(runningOpenReasoningHtml, /排查登录流程/);

  // Settled turns keep every step inline (no whole-turn fold, no top bar, no changes card) and end with a relative time.
  const settledTurn = {
    key: 'd1#2', dispatchId: 'd1', turnId: 't2', generation: 2, prompt: '修复并发刷新',
    startedAt: Date.now() - 40 * 60_000, completedAt: Date.now() - 34 * 60_000, status: 'completed', stopReason: null, usage: null, error: null,
    items: [
      { id: 'r2', kind: 'reasoning', status: 'completed', summary: '中间推理预览', text: '', startedAt: 1_500, completedAt: 4_500 },
      { id: 'c2', kind: 'command', status: 'completed', command: 'npm test', cwd: null, output: 'pass', outputTruncated: false, exitCode: 0, durationMs: 3_000, startedAt: 5_000, completedAt: 8_000 },
      { id: 'f2', kind: 'file_change', status: 'completed', files: [{ path: 'src/a.ts', change: 'update', movePath: null, diff: '@@ -1 +1 @@\n-a\n+b', added: 1, removed: 1, truncated: false }], startedAt: 8_000, completedAt: 8_500 },
      { id: 'm2', kind: 'message', status: 'completed', role: 'assistant', text: '修复已完成。', startedAt: 9_000, completedAt: 18_500 },
      { id: 's2', kind: 'settlement', settlement: 'report_done', stopReason: null, outcome: 'completed', verdict: 'approve', findings: [], summary: '已通过', diff: null, diffSource: null, startedAt: 19_000, completedAt: 19_000 },
    ],
  };
  const settledHtml = ui.renderTurn(
    { turn: settledTurn, latestResponseKey: 'd1#2:m2' },
    { editMessage: () => {} },
  );
  assert.doesNotMatch(settledHtml, /asv-turn-bar|data-asv-turn-status|asv-changes|本轮改动/, 'no status bar or changes card');
  assert.match(settledHtml, /aria-label="第 2 轮"/, 'section retains accessible turn landmark');
  assert.doesNotMatch(settledHtml, /<div class="asv-user-meta[^"]*">[\s\S]*?第 2 轮[\s\S]*?<\/div>/, 'regular user bubble omits always-visible round caption');
  assert.match(settledHtml, /<div class="asv-user-meta is-hover-only">[\s\S]*?aria-label="复制"[\s\S]*?aria-label="编辑后重发"[\s\S]*?<\/div>/, 'regular user bubble keeps hover copy and edit actions in compact hover-only row');
  assert.match(settledHtml, />Thought<\/span><span class="asv-row-dim">中间推理预览</, 'intermediate reasoning stays inline');
  assert.match(settledHtml, />Run tests</, 'intermediate command stays inline');
  assert.match(settledHtml, />Edit 2 lines<\/span><span class="asv-edit-pill" title="src\/a\.ts"><span class="asv-edit-name">a\.ts<\/span>/, 'file edits stay inline');
  assert.match(settledHtml, /修复已完成。/);
  assert.match(settledHtml, /asv-msg-actions is-visible/);
  assert.match(settledHtml, /aria-label="滚动到此回复顶部"/);
  assert.match(settledHtml, /已提交结果/);
  // An older settled turn folds its intermediate steps; edits, the answer and the result stay in view.
  const olderHtml = ui.renderTurn({ turn: settledTurn, latest: false });
  assert.match(olderHtml, /class="asv-group asv-turn-fold"[\s\S]*?Worked 6m 00s<\/span><span class="asv-group-rest"> · 2 steps/);
  assert.doesNotMatch(olderHtml, />Thought</, 'reasoning folds');
  assert.doesNotMatch(olderHtml, />Run tests</, 'command folds');
  assert.match(olderHtml, />Edit 2 lines</, 'file edit stays');
  assert.match(olderHtml, /修复已完成。/);
  assert.match(olderHtml, /已提交结果/);
  const olderOpenHtml = ui.renderTurn({ turn: settledTurn, latest: false }, { openKeys: [`turn:${settledTurn.key}`] });
  assert.match(olderOpenHtml, />Run tests</, 'opening the fold shows the steps');
  assert.match(settledHtml, /<div class="asv-turn-time"><time dateTime="[^"]+" title="[^"]+">34m ago<\/time><\/div>/);
  // Long user prompts, mid-turn steers, and orchestration dispatches keep their expand/preamble/origin controls.
  const longPrompt = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行需求说明`).join('\n');
  const specialUserHtml = ui.renderTurn({
    turn: {
      key: 'd1#4', dispatchId: 'd1', turnId: 't4', generation: 4,
      prompt: `[Worker @reviewer]\nWorkspace: C:/repo\nBranch: feat/x\n\n- Use report_done\n\nTask:\n${longPrompt}`,
      startedAt: 1_000, completedAt: 5_000, status: 'completed', stopReason: null, usage: null, error: null,
      items: [
        { id: 'u_steer', kind: 'message', status: 'completed', role: 'user', text: '再补跑一遍边界用例', startedAt: 2_000, completedAt: 2_000 },
        { id: 'm_done', kind: 'message', status: 'completed', role: 'assistant', text: '已补充。', startedAt: 3_000, completedAt: 4_500 },
      ],
    },
  });
  assert.match(specialUserHtml, /展开全部/, 'long prompt keeps expand toggle');
  assert.match(specialUserHtml, /编排指令/, 'orchestration dispatch keeps system-preamble toggle');
  assert.match(specialUserHtml, /编排派发/, 'orchestration dispatch keeps origin label');
  assert.match(specialUserHtml, /追加指令/, 'mid-turn steer keeps caption');
  assert.doesNotMatch(specialUserHtml, /<div class="asv-user-meta[^"]*">[\s\S]*?第 4 轮[\s\S]*?<\/div>/);
  assert.doesNotMatch(specialUserHtml, /asv-user-meta is-hover-only/, 'prompts with visible metadata do not collapse meta margin');

  // Attachment-only / whitespace-only user prompt without caption omits empty `.asv-user-meta`; completely empty prompt omits `.asv-user`.
  const attachmentOnlyHtml = ui.renderTurn({
    turn: {
      key: 'd1#5', dispatchId: 'd1', turnId: 't5', generation: 5, prompt: '   ',
      attachments: [{ kind: 'file', name: 'spec.md' }],
      startedAt: 1_000, completedAt: 2_000, status: 'completed', stopReason: null, usage: null, error: null,
      items: [{ id: 'm_att', kind: 'message', status: 'completed', role: 'assistant', text: '收到。', startedAt: 1_200, completedAt: 1_800 }],
    },
  });
  assert.match(attachmentOnlyHtml, /spec\.md/);
  assert.doesNotMatch(attachmentOnlyHtml, /asv-user-meta/, 'empty prompt omits empty user meta container');

  const emptyPromptHtml = ui.renderTurn({
    turn: {
      key: 'd1#6', dispatchId: 'd1', turnId: 't6', generation: 6, prompt: '   ',
      startedAt: 1_000, completedAt: 2_000, status: 'completed', stopReason: null, usage: null, error: null,
      items: [{ id: 'm_empty', kind: 'message', status: 'completed', role: 'assistant', text: '收到。', startedAt: 1_200, completedAt: 1_800 }],
    },
  });
  assert.doesNotMatch(emptyPromptHtml, /class="asv-user"/, 'blank prompt without attachments omits empty user row');

  // Failed turn with turn.error & unexplained command failure renders both outside the fold.
  const failedHtml = ui.renderTurn({
    turn: {
      key: 'd1#3', dispatchId: 'd1', turnId: 't3', generation: 3, prompt: '跑测试',
      startedAt: 1_000, completedAt: 5_000, status: 'failed', stopReason: null, usage: null, error: '进程意外退出',
      items: [
        { id: 'cf', kind: 'command', status: 'failed', command: 'npm test', cwd: null, output: 'ERR', outputTruncated: false, exitCode: 1, durationMs: 2_000, startedAt: 2_000, completedAt: 4_000 },
      ],
    },
  });
  assert.match(failedHtml, />Run tests<\/span><span class="asv-row-note">Command failed<\/span>/);
  assert.match(failedHtml, /npm test/);
  assert.doesNotMatch(failedHtml, /exit 1|asv-row-bad/, 'no loud exit-code trailer');
  assert.match(failedHtml, /role="alert"/);
  assert.match(failedHtml, /进程意外退出/);
});

test('regression checks: file link IPC target stripping, history zero timestamps, read flags, inline diffs, folding, and non-nested row triggers', () => {
  // 1. File links strip `:line[:col]` for shell-pty:open-link while keeping `:line` in the tooltip.
  const relLink = helpers.resolveSessionLinkTarget('src/auth/refresh.ts:18');
  assert.deepEqual(relLink, {
    title: 'src/auth/refresh.ts:18',
    openTarget: 'src/auth/refresh.ts',
    isFile: true,
    line: 18,
  });
  const baseCwd = process.platform === 'win32' ? 'C:\\repo' : '/repo';
  assert.ok(
    resolveTerminalLinkPath(relLink.openTarget, baseCwd),
    'stripped openTarget passes real electron resolveTerminalLinkPath',
  );
  const fileUriLink = helpers.resolveSessionLinkTarget('file:///C:/repo/src/auth/refresh.ts#L12');
  assert.deepEqual(fileUriLink, {
    title: 'C:/repo/src/auth/refresh.ts:12',
    openTarget: 'C:/repo/src/auth/refresh.ts',
    isFile: true,
    line: 12,
  });
  const encodedLoc = helpers.resolveSessionLinkTarget('#aha-native-chat-file=src%2Fauth%2Frefresh.ts%3A18%3A5');
  assert.deepEqual(encodedLoc, {
    title: 'src/auth/refresh.ts:18:5',
    openTarget: 'src/auth/refresh.ts',
    isFile: true,
    line: 18,
  });
  assert.deepEqual(helpers.resolveSessionLinkTarget('https://example.com/docs'), {
    title: 'https://example.com/docs',
    openTarget: 'https://example.com/docs',
    isFile: false,
  });

  // 2. Reopened history turns with 0 or equal timestamps never show bogus `0s`, `1s`, or `1970-01-01` clock times.
  assert.equal(
    helpers.describeTurnStatus({ status: 'completed', startedAt: 0, completedAt: 0 }, 0).label,
    'Done',
  );
  assert.equal(
    helpers.describeTurnStatus({ status: 'failed', startedAt: 0, completedAt: 0 }, 0).label,
    'Failed',
  );
  assert.equal(
    helpers.describeReasoningHeadline({ status: 'completed', startedAt: 0, completedAt: 0 }, { turnRunning: false }),
    'Thought',
  );
  assert.equal(
    helpers.describeReasoningHeadline({ status: 'completed', startedAt: 5_000, completedAt: 5_000 }, { turnRunning: false }),
    'Thought',
  );
  const historyTurnHtml = ui.renderTurn({
    turn: {
      key: 'h1#1', dispatchId: 'h1', turnId: 't1', generation: 1, prompt: '历史问题',
      startedAt: 0, completedAt: 0, status: 'completed', stopReason: null, usage: null, error: null,
      items: [
        { id: 'm1', kind: 'message', status: 'completed', role: 'assistant', text: '历史回复', startedAt: 0, completedAt: 0 },
      ],
    },
    latestResponseKey: 'h1#1:m1',
  });
  assert.match(historyTurnHtml, /历史回复/);
  assert.doesNotMatch(historyTurnHtml, /asv-turn-time/, 'epoch-0 history turns omit the relative timestamp');
  assert.doesNotMatch(historyTurnHtml, /<time\b/, 'epoch-0 historical items omit bogus 1970 clock timestamps');

  // 3. Read command detection handles `cat -n`, PowerShell `-Encoding utf8 -Path`, and read-only `sed -n`, rejecting `sed -i`.
  assert.equal(helpers.extractReadCommandFilePath('cat -n src/auth/refresh.ts'), 'src/auth/refresh.ts');
  assert.equal(helpers.extractReadCommandFilePath('head -n 50 src/auth/refresh.ts'), 'src/auth/refresh.ts');
  assert.equal(helpers.extractReadCommandFilePath('Get-Content -Encoding utf8 -Path src/auth/refresh.ts'), 'src/auth/refresh.ts');
  assert.equal(helpers.extractReadCommandFilePath("sed -n '1,120p' src/auth/refresh.ts"), 'src/auth/refresh.ts');
  assert.equal(helpers.extractReadCommandFilePath("sed -i 's/a/b/' src/auth/refresh.ts"), null);

  // 4. Inline diff extraction ignores `@@` buried inside test failure logs, while normalizing apply_patch and old_string/new_string.
  const testLog = 'FAIL tests/foo.test.mjs\n  × expected match\n@@ -1,2 +1,2 @@\n-old\n+new';
  assert.equal(helpers.extractInlineDiffFromText(testLog), null, 'command test logs are not truncated by DiffBlock');

  const applyPatchArgs = JSON.stringify({
    patch: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n const a = 1;\n-const b = 2;\n+const b = 3;\n*** End Patch',
  });
  const normalizedPatch = helpers.extractInlineDiffFromText(applyPatchArgs);
  assert.ok(normalizedPatch, 'Codex apply_patch args normalize to unified diff');
  const patchRows = helpers.parseUnifiedDiff(normalizedPatch);
  assert.ok(patchRows.some((r) => r.kind === 'hunk'));
  assert.ok(patchRows.some((r) => r.kind === 'del' && r.text === 'const b = 2;'));
  assert.ok(patchRows.some((r) => r.kind === 'add' && r.text === 'const b = 3;'));

  const editArgs = JSON.stringify({ file_path: 'src/a.ts', old_string: 'oldVal()', new_string: 'newVal()' });
  const editDiff = helpers.extractInlineDiffFromText(editArgs);
  assert.ok(editDiff, 'old_string/new_string tool args synthesize a unified diff');
  const editRows = helpers.parseUnifiedDiff(editDiff);
  assert.ok(editRows.some((r) => r.kind === 'del' && r.text === 'oldVal()'));
  assert.ok(editRows.some((r) => r.kind === 'add' && r.text === 'newVal()'));

  // 5. Back-to-back pre-tool narration folds cleanly together; back-to-back final replies stay visible; unexplained declined steps never hide.
  const preToolFold = helpers.planTurnFold(
    {
      status: 'completed',
      items: [
        { id: 'm1', kind: 'message', status: 'completed', role: 'assistant', text: '第一步检查。', startedAt: 1, completedAt: 2 },
        { id: 'm2', kind: 'message', status: 'completed', role: 'assistant', text: '马上执行命令。', startedAt: 2, completedAt: 3 },
        { id: 'c1', kind: 'command', status: 'completed', command: 'npm test', cwd: null, output: 'ok', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 3, completedAt: 4 },
        { id: 'm3', kind: 'message', status: 'completed', role: 'assistant', text: '全部通过。', startedAt: 4, completedAt: 5 },
      ],
    },
    { hasChangesCard: false },
  );
  assert.equal(preToolFold.foldedItemIds.has('m1'), true, 'earlier pre-tool narration folds');
  assert.equal(preToolFold.foldedItemIds.has('m2'), true, 'later pre-tool narration folds');
  assert.equal(preToolFold.foldedItemIds.has('m3'), false, 'final reply stays visible');

  const multiFinalAnswers = helpers.selectTurnAnswerItemIds([
    { id: 'm1', kind: 'message', status: 'completed', role: 'assistant', text: '第一段总结。', startedAt: 1, completedAt: 2 },
    { id: 'm2', kind: 'message', status: 'completed', role: 'assistant', text: '第二段补充。', startedAt: 2, completedAt: 3 },
  ]);
  assert.deepEqual([...multiFinalAnswers].sort(), ['m1', 'm2']);

  const declinedFold = helpers.planTurnFold(
    {
      status: 'interrupted',
      items: [
        { id: 'c_declined', kind: 'command', status: 'declined', command: 'rm -rf dist', cwd: null, output: '', outputTruncated: false, exitCode: null, durationMs: null, startedAt: 1, completedAt: 2 },
      ],
    },
    { hasChangesCard: false },
  );
  assert.equal(declinedFold.foldedItemIds.has('c_declined'), false, 'unexplained declined step stays visible');

  // 6. Expandable WorkLogRow renders sibling `.asv-row-trigger` and `button.asv-file-pill` (never nested `<button>` inside `<button>`), and WorkGroup omits `aria-live` from the toggle button.
  const readRowHtml = ui.renderWorkItem({
    item: {
      id: 'c_cat', kind: 'command', status: 'completed', command: 'bash -lc "cat -n src/auth/refresh.ts"',
      cwd: 'C:/repo', output: '1 export {}', outputTruncated: false, exitCode: 0, durationMs: 20, startedAt: 1, completedAt: 2,
    },
    turnKey: 'd1#1',
  });
  assert.match(readRowHtml, /<div class="asv-row-line is-expandable"><button type="button" class="asv-row-trigger" aria-expanded="false"[^>]*><\/button>/, 'expand trigger is an empty sibling button with no nested interactive controls');
  assert.match(readRowHtml, /<button type="button" class="asv-explore-target is-link"/);

  const groupHtml = ui.renderWorkGroup({
    block: {
      type: 'group', id: 'group:c1', running: true, durationMs: null,
      items: [
        { id: 'c1', kind: 'command', status: 'completed', command: 'ls', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1, completedAt: 2 },
        { id: 'c2', kind: 'command', status: 'running', command: 'npm test', cwd: null, output: '', outputTruncated: false, exitCode: null, durationMs: null, startedAt: 2, completedAt: null },
      ],
    },
    turnKey: 'd1#1',
  });
  assert.doesNotMatch(groupHtml, /<button[^>]*aria-live=/, 'WorkGroup toggle omits aria-live so LiveTimer ticks do not spam announcements');

  // 7. Turn bodies keep the disclosure scope so useTimelineScroll reveals expanded rows.
  const scopeTurnHtml = ui.renderTurn({
    turn: {
      key: 'd1#9', dispatchId: 'd1', turnId: 't9', generation: 9, prompt: 'test',
      startedAt: 1_000, completedAt: 5_000, status: 'completed', stopReason: null, usage: null, error: null,
      items: [
        { id: 'c1', kind: 'command', status: 'completed', command: 'ls', cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1_100, completedAt: 1_200 },
        { id: 'm1', kind: 'message', status: 'completed', role: 'assistant', text: 'done', startedAt: 2_000, completedAt: 4_500 },
      ],
    },
  });
  assert.match(scopeTurnHtml, /class="asv-turn-body" data-asv-disclosure-scope=""/);
});

test('Factory timeline: pure exploration grouping, Explored summaries, edit rows, command rows, and relative time', async () => {
  const cmd = (id, command, extra = {}) => ({ id, kind: 'command', status: 'completed', command, cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1, completedAt: 2, ...extra });
  const tool = (id, toolName, args, extra = {}) => ({ id, kind: 'tool_call', status: 'completed', toolType: 'tool', server: null, tool: toolName, args: JSON.stringify(args), progress: null, output: '', error: null, durationMs: 10, startedAt: 1, completedAt: 2, ...extra });
  const reasoning = (id) => ({ id, kind: 'reasoning', status: 'completed', summary: '想一想', text: '', startedAt: 1, completedAt: 2 });

  // Only reads, searches, listings, web lookups and reasoning fold; even a single read becomes a group.
  const items = [
    tool('read1', 'Read', { file_path: 'src/a.ts', limit: 120 }),
    cmd('shell1', 'npm run typecheck'),
    cmd('grep1', 'rg -n "groupTimelineItems" src'),
    tool('edit1', 'Edit', { file_path: 'src/b.ts', old_string: 'a\nb\nc', new_string: 'a\nB\nc' }),
    reasoning('think1'),
    { id: 'msg1', kind: 'message', status: 'completed', role: 'assistant', text: 'ok', startedAt: 1, completedAt: 2 },
    reasoning('think2'),
    { id: 'fc1', kind: 'file_change', status: 'completed', files: [{ path: 'src/c.ts', change: 'add', movePath: null, diff: '@@ -0,0 +1,2 @@\n+x\n+y', added: 2, removed: 0, truncated: false }], startedAt: 1, completedAt: 2 },
  ];
  const blocks = helpers.groupTimelineItems(items);
  assert.deepEqual(
    blocks.map((block) => (block.type === 'group' ? `group:${block.items.map((item) => item.id).join('+')}` : block.item.id)),
    ['group:read1', 'shell1', 'group:grep1', 'edit1', 'think1', 'msg1', 'think2', 'fc1'],
    'single reads/searches group; commands, edits, messages and lone reasoning stay standalone',
  );
  assert.equal(helpers.isExplorationItem(cmd('cat', 'cat src/a.ts')), true);
  assert.equal(helpers.isExplorationItem(cmd('pipe', 'cat src/a.ts | grep x')), false, 'chained shell is a real command');

  assert.deepEqual(helpers.summarizeExploration([items[0]]), { prefix: 'Explored', rest: '1 file' });
  assert.deepEqual(helpers.summarizeExploration([items[2]]), { prefix: 'Explored', rest: '1 search' });
  assert.deepEqual(
    helpers.summarizeExploration([...Array.from({ length: 7 }, (_, i) => cmd(`g${i}`, `rg foo${i}`)), reasoning('t')]),
    { prefix: 'Explored', rest: '7 searches and thought 1 time' },
  );
  assert.deepEqual(
    helpers.summarizeExploration([items[0], tool('r2', 'Read', { file_path: 'x.ts' }), cmd('s1', 'rg a'), reasoning('a'), reasoning('b')], { live: true }),
    { prefix: 'Exploring', rest: '2 files, 1 search and thought 2 times' },
  );

  // Explore child lines.
  assert.deepEqual(
    (({ verb, target, suffix }) => ({ verb, target, suffix }))(helpers.describeExploreLine(items[0])),
    { verb: 'Read', target: 'src/a.ts', suffix: ', limit: 120' },
  );
  assert.deepEqual(
    (({ verb, target, suffix }) => ({ verb, target, suffix }))(helpers.describeExploreLine(items[2])),
    { verb: 'Grepped for', target: '"groupTimelineItems"', suffix: ' in src' },
  );
  const longGrep = helpers.describeExploreLine(tool('g', 'Grep', { pattern: 'export function groupTimelineItems(items) and much more text', path: 'C:/repo' })).target;
  assert.match(longGrep, /^"export function groupTimeline[^"]*…"$/, 'long grep patterns are clipped with an ellipsis');
  assert.equal(helpers.describeExploreLine(cmd('ls', 'ls -la src/lib')).verb, 'Listed');

  // Edit rows from Codex file_change and Claude/Pi tool calls.
  const [codexAdd] = helpers.extractFileEdits(items[7]);
  assert.equal(codexAdd.basename, 'c.ts');
  assert.equal(helpers.formatFileEditAction(codexAdd), 'Write 2 lines');
  const [claudeEdit] = helpers.extractFileEdits(items[3]);
  assert.deepEqual({ change: claudeEdit.change, added: claudeEdit.added, removed: claudeEdit.removed, changedLines: claudeEdit.changedLines }, { change: 'update', added: 1, removed: 1, changedLines: 2 });
  assert.match(claudeEdit.diff, /^@@ -1,3 \+1,3 @@\n a\n-b\n\+B\n c$/, 'shared lines stay as context');
  assert.equal(helpers.formatFileEditAction(claudeEdit), 'Edit 2 lines');
  assert.equal(helpers.formatFileEditAction(claudeEdit, true), 'Edit file');
  const [write] = helpers.extractFileEdits(tool('w', 'Write', { file_path: 'C:/repo/src/WorkstreamMessageToolCard.tsx', content: 'line1\nline2\nline3\n' }));
  assert.deepEqual({ change: write.change, basename: write.basename, added: write.added, removed: write.removed }, { change: 'add', basename: 'WorkstreamMessageToolCard.tsx', added: 3, removed: 0 });
  assert.equal(helpers.formatFileEditAction({ change: 'update', changedLines: 1 }), 'Edit 1 line');
  const multi = helpers.extractFileEdits(tool('m', 'MultiEdit', { file_path: 'src/d.ts', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q\nr' }] }));
  assert.deepEqual({ added: multi[0].added, removed: multi[0].removed }, { added: 3, removed: 2 });
  const patch = helpers.extractFileEdits(tool('p', 'apply_patch', { patch: '*** Begin Patch\n*** Add File: new.ts\n+one\n+two\n*** Update File: old.ts\n@@\n keep\n-gone\n+here\n*** End Patch' }));
  assert.deepEqual(patch.map((edit) => [edit.change, edit.path, edit.added, edit.removed]), [['add', 'new.ts', 2, 0], ['update', 'old.ts', 1, 1]]);

  const editHtml = ui.renderWorkItem({ item: items[3], turnKey: 'd9#1' });
  assert.match(editHtml, /<span class="asv-edit-action">Edit 2 lines<\/span><span class="asv-edit-pill" title="src\/b\.ts"><span class="asv-edit-name">b\.ts<\/span><span class="asv-edit-sep" aria-hidden="true"><\/span><span class="asv-edit-add">\+1<\/span><span class="asv-edit-del">-1<\/span><\/span>/);
  assert.match(editHtml, /class="asv-row-open" aria-label="打开文件 src\/b\.ts"/);
  assert.doesNotMatch(editHtml, /asv-edit-detail/, 'collapsed edit row mounts no diff');
  const failedEditHtml = ui.renderWorkItem({ item: { ...items[3], status: 'failed', error: 'old_string not found' }, turnKey: 'd9#1' });
  assert.match(failedEditHtml, />Edit file<\/span><span class="asv-edit-pill" title="src\/b\.ts"><span class="asv-edit-name">b\.ts<\/span><\/span>/, 'failed edit pill shows only the name');
  assert.match(failedEditHtml, /<span class="asv-row-note">Error editing file<\/span>/);
  const openWriteHtml = ui.renderTurn(
    { turn: { key: 'd9#1', dispatchId: 'd9', turnId: 't', generation: 1, prompt: '继续', startedAt: 1, completedAt: 2, status: 'completed', stopReason: null, usage: null, error: null, items: [items[7]] } },
    { openKeys: ['item:d9#1:fc1'] },
  );
  assert.match(openWriteHtml, /asv-edit-row" data-asv-row="true" data-open="true" data-change="add"/);
  assert.match(openWriteHtml, /class="asv-row-detail asv-edit-detail"/);
  assert.doesNotMatch(openWriteHtml, /打开文件<\/button>/, 'no separate open-file bar above the diff');

  // Command titles and the terminal card.
  assert.deepEqual(helpers.summarizeCommandTitle('git -C "C:/repo" status --short'), { title: 'Git status', derived: true });
  assert.deepEqual(helpers.summarizeCommandTitle('npm run typecheck'), { title: 'Run typecheck', derived: true });
  assert.deepEqual(helpers.summarizeCommandTitle('npm run test:fast'), { title: 'Run test:fast', derived: true });
  assert.deepEqual(helpers.summarizeCommandTitle('bash', JSON.stringify({ command: 'npm test', description: 'Build and run new unit tests' })), { title: 'Build and run new unit tests', derived: true });
  assert.equal(helpers.summarizeCommandTitle('echo hi && make').derived, false);
  const longOutput = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  const shellHtml = ui.renderTurn(
    { turn: { key: 'd9#2', dispatchId: 'd9', turnId: 't', generation: 2, prompt: 'go', startedAt: 1, completedAt: 2, status: 'completed', stopReason: null, usage: null, error: null, items: [cmd('sh', 'git -C "C:/repo" worktree list', { output: longOutput, exitCode: 1, status: 'failed' })] } },
    { openKeys: ['item:d9#2:sh'] },
  );
  assert.match(shellHtml, />Git worktree<\/span><span class="asv-row-note">Command failed<\/span>/);
  assert.match(shellHtml, /class="asv-term is-clamped"/);
  assert.match(shellHtml, /<span class="asv-term-prompt" aria-hidden="true">\$ <\/span>git -C &quot;C:\/repo&quot; worktree list/);
  assert.match(shellHtml, /class="asv-term-more" aria-expanded="false" aria-label="展开全部输出"/);
  assert.match(shellHtml, /aria-label="复制命令与输出"/);

  // Relative time.
  const now = 10 * 86_400_000;
  assert.equal(helpers.formatRelativeTime(now - 5_000, now), 'just now');
  assert.equal(helpers.formatRelativeTime(now - 34 * 60_000, now), '34m ago');
  assert.equal(helpers.formatRelativeTime(now - 2 * 3_600_000, now), '2h ago');
  assert.equal(helpers.formatRelativeTime(now - 3 * 86_400_000, now), '3d ago');
  assert.equal(helpers.formatRelativeTime(0, now), '');
});

test('Factory timeline review fixes: failures stay visible, mutating find, editor view, empty file_change, diff gutters, titles, and time', async () => {
  const cmd = (id, command, extra = {}) => ({ id, kind: 'command', status: 'completed', command, cwd: null, output: '', outputTruncated: false, exitCode: 0, durationMs: 10, startedAt: 1, completedAt: 2, ...extra });
  const tool = (id, toolName, args, extra = {}) => ({ id, kind: 'tool_call', status: 'completed', toolType: 'tool', server: null, tool: toolName, args: typeof args === 'string' ? args : JSON.stringify(args), progress: null, output: '', error: null, durationMs: 10, startedAt: 1, completedAt: 2, ...extra });
  const turn = (key, items) => ({ key, dispatchId: 'd8', turnId: 't', generation: 1, prompt: 'go', startedAt: 1, completedAt: 2, status: 'completed', stopReason: null, usage: null, error: null, items });

  // Failed or declined exploration never hides inside a collapsed `Explored` group.
  const failedRead = tool('fr', 'Read', { file_path: 'src/gone.ts' }, { status: 'failed', error: 'ENOENT' });
  const erroredRead = tool('er', 'Read', { file_path: 'src/gone.ts' }, { error: 'ENOENT' });
  const failedGrep = cmd('fg', 'rg -n foo src', { exitCode: 2, status: 'completed' });
  const declinedLs = cmd('dl', 'ls src', { status: 'declined' });
  for (const item of [failedRead, erroredRead, failedGrep, declinedLs]) {
    assert.equal(helpers.isExplorationItem(item), false, `${item.id} stays standalone`);
  }
  const okRead = tool('ok', 'Read', { file_path: 'src/a.ts' });
  assert.deepEqual(
    helpers.groupTimelineItems([okRead, failedRead, cmd('g2', 'rg bar')]).map((b) => (b.type === 'group' ? `group:${b.items.map((i) => i.id).join('+')}` : b.item.id)),
    ['group:ok', 'fr', 'group:g2'],
  );
  assert.match(ui.renderWorkItem({ item: failedRead, turnKey: 'd8#1' }), /<span class="asv-row-note">Failed<\/span>/);

  // Mutating `find` is a real command, plain `find` is a listing.
  assert.equal(helpers.classifyWorkItem(cmd('f1', 'find . -name "*.tmp" -delete')), 'command');
  assert.equal(helpers.classifyWorkItem(cmd('f2', 'find . -name "*.log" -exec rm {} +')), 'command');
  assert.equal(helpers.classifyWorkItem(cmd('f3', 'find src -execdir touch x {} +')), 'command');
  assert.equal(helpers.classifyWorkItem(cmd('f4', 'find . -fprint out.txt')), 'command');
  assert.equal(helpers.classifyWorkItem(cmd('f5', 'find src -name "*.ts"')), 'listFiles');
  assert.equal(helpers.isExplorationItem(cmd('f1', 'find . -delete')), false);

  // str_replace_editor `view` is a read; its edit commands are file changes.
  const view = tool('v', 'str_replace_editor', { command: 'view', path: 'src/a.ts' });
  assert.equal(helpers.classifyWorkItem(view), 'read');
  assert.equal(helpers.isExplorationItem(view), true);
  assert.deepEqual(helpers.extractFileEdits(view), []);
  assert.equal(helpers.describeExploreLine(view).target, 'src/a.ts');
  const strEdit = tool('se', 'str_replace_editor', { command: 'str_replace', path: 'src/a.ts', old_str: 'a', new_str: 'b' });
  assert.equal(helpers.classifyWorkItem(strEdit), 'fileChange');
  assert.equal(helpers.extractFileEdits(strEdit)[0].changedLines, 2);

  // Antigravity names a read by its display title; it still folds like any other read.
  const agyPath = 'C:\\repo\\src\\a.ts';
  const agyRead = tool('ar', 'File /C:/repo/src/a.ts', { EndLine: 200, Path: agyPath, StartLine: 1 });
  const agyWhole = tool('aw', 'File /C:/repo/src/my file.ts', { Path: 'C:\\repo\\src\\my file.ts' });
  const agyFailed = tool('af', 'File /C:/repo/gone.ts', { Path: 'C:\\repo\\gone.ts' }, { status: 'failed', error: 'ENOENT' });
  const agyThought = { id: 'at', kind: 'reasoning', status: 'completed', summary: 'x', text: '', startedAt: 1, completedAt: 2 };
  assert.deepEqual(
    helpers.groupTimelineItems([agyRead, agyThought, agyWhole, agyFailed]).map((b) => (b.type === 'group' ? `group:${b.items.map((i) => i.id).join('+')}` : b.item.id)),
    ['group:ar+at+aw', 'af'],
  );
  assert.deepEqual(helpers.summarizeExploration([agyRead, agyThought, agyWhole]), { prefix: 'Explored', rest: '2 files and thought 1 time' });
  assert.deepEqual(
    (({ verb, target, suffix, openPath }) => ({ verb, target, suffix, openPath }))(helpers.describeExploreLine(agyRead)),
    { verb: 'Read', target: agyPath, suffix: ', lines 1-200', openPath: agyPath },
  );
  assert.equal(helpers.classifyWorkItem(tool('ax', 'File /C:/repo/src/a.ts', { Path: agyPath, Mode: 'x' })), 'other', 'unknown arguments are not assumed to be a read');

  // Timelines saved before the driver read its diffs hold Antigravity's writes under the same title.
  const agyTitle = 'File /C:/repo/src/a.ts';
  const agyWrites = [
    tool('w1', agyTitle, { Content: 'a\nb\n', Overwrite: true, Path: agyPath }),
    tool('w2', agyTitle, { Path: agyPath, Replacement: 'x\nnew', Target: 'x\nold' }),
    tool('w3', agyTitle, { Edits: [{ Replacement: 'b', Target: 'a' }, { Replacement: 'c\nd', Target: 'c' }], Path: agyPath }),
  ];
  assert.deepEqual(agyWrites.map((item) => helpers.extractFileEdits(item).map(({ change, path, added, removed }) => [change, path, added, removed])), [
    [['add', agyPath, 2, 0]], [['update', agyPath, 1, 1]], [['update', agyPath, 2, 1]],
  ]);
  assert.equal(helpers.groupTimelineItems(agyWrites).every((block) => block.type === 'item'), true, 'writes never fold into a tool group');
  assert.equal(agyWrites.some((item) => helpers.fileEditNeedsFullArgs(item)), false);
  const cut = (item) => ({ ...item, args: `${item.args.slice(0, -12)}\n…[truncated]`, fullText: { args: item.args.length } });
  for (const item of agyWrites) {
    const [edit] = helpers.extractFileEdits(cut(item));
    assert.deepEqual([edit.path, edit.change, edit.diff], ['C:/repo/src/a.ts', item.id === 'w1' ? 'add' : 'update', '']);
    assert.equal(helpers.fileEditNeedsFullArgs(cut(item)), true);
  }
  // Saved Grok, OpenCode and Pi edits: other tool and key names, and arguments cut before they parse.
  const saved = [
    tool('s1', 'search_replace', { variant: 'SearchReplace', file_path: 'a.ts', old_string: 'x', new_string: 'y\nz' }),
    tool('s2', 'edit', { path: 'a.ts', oldString: 'x', newString: 'y\nz' }),
    tool('s3', 'edit', { path: 'a.ts', edits: [{ oldText: 'x', newText: 'y\nz' }] }),
  ];
  for (const item of saved) {
    assert.deepEqual(helpers.extractFileEdits(item).map(({ change, path, added, removed }) => [change, path, added, removed]), [['update', 'a.ts', 2, 1]]);
    assert.equal(helpers.fileEditNeedsFullArgs(item), false);
  }
  const cutWrite = cut(tool('s4', 'write', { path: 'C:\\a "b".ts', content: '{"path":"no.ts"}\nmore than the tail' }));
  assert.equal(helpers.extractFileEdits(cutWrite)[0].path, 'C:\\a "b".ts');
  assert.equal(helpers.fileEditNeedsFullArgs(cutWrite), true);
  assert.equal(helpers.extractFileEdits(cut(tool('s5', 'write', { content: '{"path":"no.ts"}', path: 'a.ts' })))[0].path, '', 'a path inside the content is not the target');
  assert.equal(helpers.classifyWorkItem({ ...tool('w4', 'File report', {}), args: '{"title":"x\n…[truncated]' }), 'other');
  assert.equal(helpers.classifyWorkItem(tool('ay', 'File report', { title: 'bug' })), 'other');

  // Several commands or tool calls in a row fold with the exploration around them, on every CLI.
  const shape = (list, standalone) => helpers.groupTimelineItems(list, standalone).map((b) => (b.type === 'group' ? `group:${b.items.map((i) => i.id).join('+')}` : b.item.id));
  const mcp = (id, extra = {}) => tool(id, 'ListAgents', {}, { toolType: 'mcp', server: 'aha', ...extra });
  const c1 = cmd('c1', 'npm run build');
  const c2 = cmd('c2', 'npm test');
  assert.deepEqual(shape([okRead, c1, agyThought]), ['group:ok', 'c1', 'at'], 'a lone command keeps its row');
  assert.deepEqual(shape([okRead, c1, agyThought, c2]), ['group:ok+c1+at+c2']);
  assert.deepEqual(shape([mcp('m1'), agyThought, mcp('m2')]), ['group:m1+at+m2']);
  assert.deepEqual(shape([c1, failedGrep, c2]), ['c1', 'fg', 'c2'], 'a failure stays visible and splits the run');
  assert.deepEqual(shape([c1, declinedLs, c2]), ['c1', 'dl', 'c2']);
  assert.deepEqual(shape([c1, strEdit, c2]), ['c1', 'se', 'c2'], 'edits stay visible');
  assert.deepEqual(shape([mcp('m1'), mcp('card'), mcp('m2')], (item) => item.id === 'card'), ['m1', 'card', 'm2']);
  assert.deepEqual(helpers.summarizeExploration([okRead, c1, agyThought, c2, mcp('m1')]), { prefix: 'Ran', rest: '2 commands and 1 tool call, explored 1 file and thought 1 time' });
  assert.deepEqual(helpers.summarizeExploration([mcp('m1'), agyThought, mcp('m2')], { live: true }), { prefix: 'Calling', rest: '2 tools, thought 1 time' });
  assert.deepEqual(helpers.summarizeExploration([cmd('a1', 'MCP Tool ListAgents'), cmd('a2', 'MCP Tool ReadTask')]), { prefix: 'Called', rest: '2 tools' }, 'Antigravity MCP titles are not shell commands');

  // Between two steps the newest group of a running turn stays live and names its latest step.
  const runningTurn = { ...turn('d8#5', [okRead, c1, c2]), status: 'running', completedAt: null };
  assert.match(ui.renderTurn({ turn: runningTurn }), /asv-group-prefix">Running<\/span><span class="asv-group-rest"> 2 commands, explored 1 file<\/span><\/span><span class="asv-group-now"> · npm test</);
  assert.doesNotMatch(ui.renderTurn({ turn: turn('d8#5', [okRead, c1, c2]) }), /asv-group-now/);
  // A row the reader opened before it folded keeps its group open; long groups can be closed from the end.
  assert.match(ui.renderTurn({ turn: runningTurn }, { openKeys: ['item:d8#5:c1'] }), /asv-group-body/);
  const many = turn('d8#6', Array.from({ length: 13 }, (_, i) => cmd(`n${i}`, `npm run s${i}`)));
  assert.match(ui.renderTurn({ turn: many }, { openKeys: ['group:d8#6:group:n0'] }), /asv-group-end">收起</);

  // Paths read relative to the working directory; outside paths keep their tail.
  assert.equal(helpers.describeExploreLine(agyRead, 'c:/Repo/').target, 'src/a.ts');
  assert.equal(helpers.describeExploreLine(agyRead, 'c:/Repo/').openPath, agyPath, 'opening still uses the full path');
  assert.equal(helpers.displayPathIn('C:\\repo-other\\a.ts', 'C:\\repo'), 'C:\\repo-other\\a.ts');
  assert.equal(helpers.displayPathIn('/Repo/a.ts', '/repo'), '/Repo/a.ts', 'POSIX paths are case-sensitive');
  assert.equal(helpers.displayPathIn('C:/repo', 'C:/repo'), '.');
  assert.match(helpers.displayPathIn(`C:/elsewhere/${'deep/'.repeat(20)}end.ts`, 'C:/repo'), /^….*\/end\.ts$/);

  // An empty `file_change` still renders one calm edit row.
  const emptyChange = { id: 'ec', kind: 'file_change', status: 'running', files: [], startedAt: 1, completedAt: null };
  const emptyHtml = ui.renderWorkItem({ item: emptyChange, turnKey: 'd8#1' });
  assert.match(emptyHtml, /class="asv-row asv-edit-row"[^>]*data-change="update"/);
  assert.match(emptyHtml, /<span class="asv-edit-action asv-shimmer">Edit file<\/span>/);

  // Declined wins over failed; both labels never show together.
  const declinedEdit = tool('de', 'Edit', { file_path: 'src/b.ts', old_string: 'a', new_string: 'b' }, { status: 'declined', error: 'User declined' });
  const declinedHtml = ui.renderWorkItem({ item: declinedEdit, turnKey: 'd8#1' });
  assert.match(declinedHtml, />Edit declined</);
  assert.doesNotMatch(declinedHtml, /Error editing file/);

  // No derivable diff: the expanded row falls back to the raw tool arguments.
  const truncatedEdit = tool('te', 'Edit', '{"file_path": "src/x.ts", "old_str');
  const truncatedHtml = ui.renderTurn({ turn: turn('d8#2', [truncatedEdit]) }, { openKeys: ['item:d8#2:te'] });
  assert.match(truncatedHtml, /class="asv-output is-command"/);
  assert.doesNotMatch(truncatedHtml, /没有可显示的差异/);

  // Diff stats come from the hunk parser: `---`/`+++` headers between files are not changes.
  const multiFile = '--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n--- a/y.ts\n+++ b/y.ts\n@@ -1,1 +1,2 @@\n c\n+d\n';
  const [statsEdit] = helpers.extractFileEdits(tool('ms', 'Edit', { file_path: 'x.ts' }, { output: multiFile }));
  assert.deepEqual({ added: statsEdit.added, removed: statsEdit.removed }, { added: 2, removed: 1 });

  // apply_patch `*** Add File` hunks start at -0,0, and pure-add previews drop the banner row.
  const [added] = helpers.extractFileEdits(tool('ap', 'apply_patch', { patch: '*** Begin Patch\n*** Add File: new.ts\n+one\n+two\n*** End Patch' }));
  assert.match(added.diff, /^--- a\/new\.ts\n\+\+\+ b\/new\.ts\n@@ -0,0 \+1,2 @@\n\+one\n\+two$/);
  const addRows = helpers.dropPureAddHunkRows(helpers.diffDisplayRows('@@ -0,0 +1,2 @@\n+one\n+two', { change: 'add', headers: 'drop' }).rows);
  assert.deepEqual(addRows.map((row) => [row.kind, row.newLine]), [['add', 1], ['add', 2]]);
  const mixedRows = helpers.dropPureAddHunkRows(helpers.diffDisplayRows('@@ -1,1 +1,2 @@\n a\n+b', { change: 'add', headers: 'drop' }).rows);
  assert.equal(mixedRows[0].kind, 'hunk', 'a diff with context keeps its hunk header');
  const writeHtml = ui.renderTurn(
    { turn: turn('d8#3', [tool('w', 'Write', { file_path: 'src/new.ts', content: 'one\ntwo\n' })]) },
    { openKeys: ['item:d8#3:w'] },
  );
  assert.match(writeHtml, /data-change="add"/);
  assert.doesNotMatch(writeHtml, /@@ -0,0/, 'Write preview starts at line 1 with no hunk banner');
  assert.doesNotMatch(writeHtml, /udiff-row is-hunk/);

  // Git global flags are skipped before the subcommand.
  assert.deepEqual(helpers.summarizeCommandTitle('git --no-pager -C repo status'), { title: 'Git status', derived: true });
  assert.deepEqual(helpers.summarizeCommandTitle('git -c core.pager=cat --no-pager --git-dir .git log -1'), { title: 'Git log', derived: true });
  assert.deepEqual(helpers.summarizeCommandTitle('git -P diff --stat'), { title: 'Git diff', derived: true });

  // Terminal card: CRLF output is trimmed and the expand control marks itself as a disclosure.
  const crlfHtml = ui.renderTurn(
    { turn: turn('d8#4', [cmd('cr', 'make build', { output: Array.from({ length: 20 }, (_, i) => `l${i}`).join('\r\n') + '\r\n' })]) },
    { openKeys: ['item:d8#4:cr'] },
  );
  assert.match(crlfHtml, /l19<\/span>/);
  assert.match(crlfHtml, /class="asv-term-more" aria-expanded="false"/);

  // Relative time never reads `0y ago` just under a year.
  const now = 400 * 86_400_000;
  for (const days of [360, 362, 364]) assert.equal(helpers.formatRelativeTime(now - days * 86_400_000, now), '11mo ago');
  assert.equal(helpers.formatRelativeTime(now - 365 * 86_400_000, now), '1y ago');
  assert.equal(helpers.formatRelativeTime(now - 45 * 86_400_000, now), '1mo ago');
});

test('SessionDisclosureStore isolates per-key notifications and static class markers replace :has() hooks', () => {
  const store = ui.createSessionDisclosureStore(2);
  let hitsA = 0;
  let hitsB = 0;
  let hitsC = 0;
  const unsubA = store.subscribe('g:a', () => { hitsA += 1; });
  const unsubB = store.subscribe('g:b', () => { hitsB += 1; });
  const unsubC = store.subscribe('other:c', () => { hitsC += 1; });

  // Toggling g:a notifies only g:a.
  store.write('g:a', true, 'g:');
  assert.equal(store.read('g:a'), true);
  assert.deepEqual([hitsA, hitsB, hitsC], [1, 0, 0]);

  // Idempotent write notifies nobody.
  store.write('g:a', true, 'g:');
  assert.deepEqual([hitsA, hitsB, hitsC], [1, 0, 0]);

  // Group-exclusive write notifies both g:a (closed) and g:b (opened), leaving other:c untouched.
  store.write('g:b', true, 'g:');
  assert.equal(store.read('g:a'), false);
  assert.equal(store.read('g:b'), true);
  assert.deepEqual([hitsA, hitsB, hitsC], [2, 1, 0]);

  // Writing a third key evicts the oldest entry (g:a) and notifies both the evicted and new keys.
  store.write('other:c', true);
  assert.equal(store.read('g:a'), undefined);
  assert.equal(store.read('other:c'), true);
  assert.deepEqual([hitsA, hitsB, hitsC], [3, 1, 1]);

  unsubA();
  unsubB();
  unsubC();

  // Inline-code file link marks data-code-link="true"; plain-text file link does not.
  const existing = new Set(['package.json', 'src/app.ts']);
  const mdHtml = ui.renderMarkdown({
    text: '查看 `package.json` 和 src/app.ts',
    linkifyFilePaths: true,
    fileLinkExists: (link) => existing.has(link.pathText),
  });
  assert.match(mdHtml, /<a class="asv-md-link" data-file-link="true" data-code-link="true"[^>]*><code>package\.json<\/code><\/a>/);
  assert.doesNotMatch(mdHtml, /data-code-link="true"[^>]*>src\/app\.ts<\/a>/);

  // Settled assistant reply marks .asv-assistant.has-foot; running reply does not.
  const settledHtml = ui.renderTurn({
    turn: {
      key: 'd9#1', dispatchId: 'd9', turnId: 't1', generation: 1, prompt: 'hi',
      startedAt: 1, completedAt: 2, status: 'completed', stopReason: null, usage: null, error: null,
      items: [{ id: 'm1', kind: 'message', status: 'completed', role: 'assistant', text: 'done', startedAt: 1, completedAt: 2 }],
    },
  });
  assert.match(settledHtml, /class="asv-assistant has-foot"/);
});

test('splitMarkdownBlocks freezes settled blocks with accurate line offsets while protecting fences, loose lists, and reference definitions', async () => {
  // Streaming stability: trailing blank lines do not split prematurely, and settled block 0 stays identical as tail grows.
  assert.deepEqual(helpers.splitMarkdownBlocks('第一段\n\n'), [{ text: '第一段\n\n', lineOffset: 0 }]);
  const step1 = helpers.splitMarkdownBlocks('第一段\n\n第二');
  const step2 = helpers.splitMarkdownBlocks('第一段\n\n第二段继续输出');
  assert.deepEqual(step1[0], { text: '第一段', lineOffset: 0 });
  assert.deepEqual(step2[0], step1[0]);
  assert.deepEqual(step2[1], { text: '第二段继续输出', lineOffset: 2 });

  // Fenced code blocks (including internal blank lines, unclosed streaming fences, and [ref]: inside fences) never split mid-fence.
  const fenced = [
    '说明文字',
    '',
    '```ts',
    'const a = 1;',
    '',
    '[not-a-ref]: https://example.com',
    'const b = 2;',
    '```',
    '紧接正文',
  ].join('\n');
  assert.deepEqual(helpers.splitMarkdownBlocks(fenced), [
    { text: '说明文字', lineOffset: 0 },
    { text: '```ts\nconst a = 1;\n\n[not-a-ref]: https://example.com\nconst b = 2;\n```', lineOffset: 2 },
    { text: '紧接正文', lineOffset: 8 },
  ]);

  const unclosed = '前缀\n\n```python\ndef f():\n\n    return 1\n';
  assert.deepEqual(helpers.splitMarkdownBlocks(unclosed), [
    { text: '前缀', lineOffset: 0 },
    { text: '```python\ndef f():\n\n    return 1\n', lineOffset: 2 },
  ]);

  // Inline triple backticks do not open a fenced block.
  assert.deepEqual(helpers.splitMarkdownBlocks('包含 ```inline``` 代码\n\n下一段'), [
    { text: '包含 ```inline``` 代码', lineOffset: 0 },
    { text: '下一段', lineOffset: 2 },
  ]);

  // Loose lists and indented continuations stay together until a non-list top-level block begins.
  const looseList = '引导语：\n- item 1\n\n  continuation\n\n- item 2\n\n结束段落';
  assert.deepEqual(helpers.splitMarkdownBlocks(looseList), [
    { text: '引导语：\n- item 1\n\n  continuation\n\n- item 2', lineOffset: 0 },
    { text: '结束段落', lineOffset: 7 },
  ]);

  // Reference link / footnote definitions outside fences fall back to a single AST block.
  const withRef = '请看 [文档][doc]\n\n[doc]: https://example.com';
  assert.deepEqual(helpers.splitMarkdownBlocks(withRef), [{ text: withRef, lineOffset: 0 }]);
  const refHtml = ui.renderMarkdown({ text: withRef });
  assert.match(refHtml, /title="https:\/\/example\.com"[^>]*>文档<\/a>/);

  // Pure prose blocks skip workspace file-link scanning; paths / inline code / markdown links opt in.
  assert.equal(helpers.mayContainWorkspaceFileLink('纯中文说明文字，没有任何路径。'), false);
  assert.equal(helpers.mayContainWorkspaceFileLink('查看 src/app.ts'), true);
  assert.equal(helpers.mayContainWorkspaceFileLink('查看 `package.json`'), true);
  assert.equal(helpers.mayContainWorkspaceFileLink('查看 [说明](guide.md)'), true);

  // While streaming with fadeWords, only the tail block gets word-fade wrappers; settled earlier blocks stay static.
  const streamHtml = ui.renderMarkdown({
    text: '已稳定第一段\n\n正在输出第二段',
    streaming: true,
    fadeWords: true,
  });
  assert.match(streamHtml, /<p>已稳定第一段<\/p>/, 'settled prefix block stays static without word-fade spans');
  assert.match(streamHtml, /<p><span data-word-group="">[\s\S]*正[\s\S]*段[\s\S]*<\/span><\/p>/, 'tail block keeps word-fade');

  // Code block disclosureKey preserves exact 1-based line numbers across split blocks (line 5 = 1-based line of ```ts).
  const multiDoc = '段落一\n\n段落二\n\n```ts\nconst x = 1;\n```';
  const wrappedHtml = ui.renderMarkdownWithDisclosures(
    { text: multiDoc, rowKey: 'd9#2:m1' },
    ['code-wrap:d9#2:m1:5'],
  );
  assert.match(wrappedHtml, /class="asv-code" data-lang="ts" data-wrapped="true"/);

  // Multi-file checkPaths batch coalesces into a single watcher notification even when multiple files exist.
  const multiExisting = new Set(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  const checker = helpers.createSessionFileLinkChecker('C:/repo', async ({ cwd, paths }) => ({
    ok: true,
    existing: Object.fromEntries(
      paths.filter((p) => multiExisting.has(p)).map((p) => [p, { path: `${cwd}/${p}`, isDirectory: false }]),
    ),
  }));
  const watcher = checker.watch();
  let multiNotifications = 0;
  const unsub = watcher.subscribe(() => { multiNotifications += 1; });
  for (const p of multiExisting) {
    assert.equal(watcher.getSnapshot().check({ pathText: p, line: null, column: null, startIndex: 0, endIndex: p.length, displayText: p }), false);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(multiNotifications, 1, 'multiple verified paths from one IPC batch trigger a single refresh');
  for (const p of multiExisting) {
    assert.equal(watcher.getSnapshot().check({ pathText: p, line: null, column: null, startIndex: 0, endIndex: p.length, displayText: p }), true);
  }
  unsub();
});

test('code highlight LRU cache, large CodeBlock windowing, and volume-based turn virtualization', () => {
  // 1. Code highlight LRU cache: hits, language/theme separation, LRU bump, entry & char caps.
  const cache = helpers.createCodeHighlightCache(2, 20);
  const srcA = { kind: 'code', lines: ['const a = 1;'] };
  const srcB = { kind: 'code', lines: ['const b = 2;'] };
  const srcC = { kind: 'code', lines: ['const c = 3;'] };
  const tokA = [[{ text: 'const a = 1;', color: '#111' }]];
  const tokB = [[{ text: 'const b = 2;', color: '#222' }]];
  const tokC = [[{ text: 'const c = 3;', color: '#333' }]];

  cache.set(srcA, 'ts', 'light', tokA);
  assert.equal(cache.get(srcA, 'ts', 'light'), tokA);
  assert.equal(cache.get(srcA, 'ts', 'dark'), undefined, 'appearance separates cache keys');
  assert.equal(cache.get(srcA, 'js', 'light'), undefined, 'language separates cache keys');

  // Char budget (20 chars): srcA (12) + srcB (12) > 20 -> evicts srcA.
  cache.set(srcB, 'ts', 'light', tokB);
  assert.equal(cache.get(srcA, 'ts', 'light'), undefined);
  assert.equal(cache.get(srcB, 'ts', 'light'), tokB);

  // Entry cap (2) with generous char budget: bumping A makes B the eviction victim.
  const cache2 = helpers.createCodeHighlightCache(2, 1000);
  cache2.set(srcA, 'ts', 'light', tokA);
  cache2.set(srcB, 'ts', 'light', tokB);
  assert.equal(cache2.get(srcA, 'ts', 'light'), tokA, 'get refreshes LRU recency');
  cache2.set(srcC, 'ts', 'light', tokC);
  assert.equal(cache2.get(srcB, 'ts', 'light'), undefined);
  assert.equal(cache2.get(srcA, 'ts', 'light'), tokA);
  assert.equal(cache2.get(srcC, 'ts', 'light'), tokC);

  // Diff sources are keyed separately by row kind and text.
  const diffAdd = { kind: 'diff', rows: [{ kind: 'add', text: 'x' }] };
  const diffDel = { kind: 'diff', rows: [{ kind: 'del', text: 'x' }] };
  cache2.set(diffAdd, 'ts', 'light', tokA);
  assert.equal(cache2.get(diffAdd, 'ts', 'light'), tokA);
  assert.equal(cache2.get(diffDel, 'ts', 'light'), undefined);

  // 2. Large CodeBlock windowing: >200 unwrapped lines window with sizer; wrapped mode stays unwindowed.
  const longCode = Array.from({ length: 240 }, (_, i) => (i === 150 ? `const widestLine_${'x'.repeat(80)} = ${i};` : `const v${i} = ${i};`)).join('\n');
  const mdLong = `\`\`\`ts\n${longCode}\n\`\`\``;
  const windowedHtml = ui.renderMarkdownWithDisclosures({ text: mdLong, rowKey: 'd10#1:m1' });
  assert.match(windowedHtml, /class="asv-code" data-lang="ts" data-windowed="true"/);
  assert.match(windowedHtml, /data-virtual-count="240"/);
  assert.match(windowedHtml, /class="asv-code-sizer" aria-hidden="true">const widestLine_x+/);
  assert.doesNotMatch(windowedHtml, /const v239 = 239;/, 'off-window lines are omitted from initial window');

  const wrappedLongHtml = ui.renderMarkdownWithDisclosures(
    { text: mdLong, rowKey: 'd10#1:m1' },
    ['code-wrap:d10#1:m1:1'],
  );
  assert.doesNotMatch(wrappedLongHtml, /data-windowed="true"/, 'wrapped code blocks do not use fixed-height windowing');
  assert.match(wrappedLongHtml, /const v239 = 239;/);

  // 3. Volume-based turn virtualization: small sessions stay unvirtualized; heavy medium sessions virtualize.
  const smallTurns = Array.from({ length: 3 }, () => ({
    prompt: 'x'.repeat(20_000),
    items: Array.from({ length: 60 }, () => ({ kind: 'message', text: 'a'.repeat(1_000) })),
  }));
  assert.equal(helpers.shouldVirtualizeTurns(smallTurns), false, 'below floorTurns (4) stays unvirtualized');

  const itemHeavyTurns = Array.from({ length: 5 }, () => ({
    prompt: 'hi',
    items: Array.from({ length: 25 }, () => ({ kind: 'tool_call' })),
  }));
  assert.equal(helpers.shouldVirtualizeTurns(itemHeavyTurns), true, '125 items across 5 turns triggers virtualization');

  const charHeavyTurns = Array.from({ length: 4 }, () => ({
    prompt: 'hi',
    items: [{ kind: 'message', text: 'a'.repeat(12_500) }],
  }));
  assert.equal(helpers.shouldVirtualizeTurns(charHeavyTurns), true, '50k eager prose chars across 4 turns triggers virtualization');

  const collapsedOutputOnly = Array.from({ length: 4 }, () => ({
    prompt: 'hi',
    items: [{ kind: 'command', text: 'a'.repeat(50_000) }],
  }));
  assert.equal(helpers.shouldVirtualizeTurns(collapsedOutputOnly), false, 'collapsed command text does not trigger char-volume virtualization');

  const sixteenLightTurns = Array.from({ length: 16 }, () => ({ prompt: 'hi', items: [] }));
  assert.equal(helpers.shouldVirtualizeTurns(sixteenLightTurns), true, '16 turns triggers virtualization');
});

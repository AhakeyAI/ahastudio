import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import electron from 'electron'
import { BrainCommands, isBrainWrite, parseBrainCommand, resolveBrainId } from '../dist-electron/project-brain/commands.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { collectSeeds, verifyEvidence } from '../dist-electron/project-brain/evidence.js'
import { registerBrainIpc } from '../dist-electron/ipc/project-brain.js'
import { BrainReader } from '../dist-electron/project-brain/query.js'
import { USER_LAYER_ID } from '../dist-electron/project-brain/model.js'

// List rows are separate from the receipt text so each can carry its own buttons.
const listed = receipt => [receipt.text, ...(receipt.rows ?? []).map(row => row.text)].join('\n')

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-command-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  git('init', '-q')
  mkdirSync(join(cwd, 'docs'))
  writeFileSync(join(cwd, 'docs', 'adr-design.md'), '决策：保持人工确认，避免错误提交。')
  writeFileSync(join(cwd, 'AGENTS.md'), 'do not duplicate this')
  writeFileSync(join(cwd, 'a.ts'), 'const initial = true\n')
  git('add', 'docs/adr-design.md', 'a.ts', 'AGENTS.md')
  git('commit', '-qm', 'initial')
  writeFileSync(join(cwd, 'a.ts'), 'const auto = true\n')
  git('add', 'a.ts')
  git('commit', '-qm', 'feat(permissions): Auto TASK-7')
  const root = join(dir, 'data')
  let now = 1000
  const tasks = [{ key: 'ws/TASK-7', id: 'TASK-7', title: 'auto', status: 'done' }]
  const service = new BrainCommands(root, { secrets: () => [], clock: () => ++now }, async () => tasks)
  const run = (text, role = 'direct') => service.run(() => ({ sessionId: 's', role, cwd }), '/brain ' + text)
  return { root, cwd, run, git, tasks, service }
}

test('E1/E2: explicit seeds, original path evidence, live task and worktree checks, no status copied', async t => {
  const { root, cwd, run, git, tasks } = fixture(t)
  await run('help')
  assert.equal(existsSync(root), false)
  const { batch } = await run('seed')
  assert.ok(batch.items.some(e => e.label.includes('保持人工确认')))
  assert.ok(!JSON.stringify(batch).includes('do not duplicate'))
  const id = batch.items.find(e => e.label.includes('Auto')).id
  assert.match((await run('list')).text, /没有匹配/)
  await assert.rejects(run('approve ' + id + '@r1'))
  const preview = await run('select ' + batch.id + ' ' + id)
  await run('confirm ' + preview.confirm)
  await assert.rejects(run('confirm ' + preview.confirm))
  assert.match((await run('show ' + id)).text, /当前状态 done/)
  tasks[0].status = 'canceled'
  assert.match((await run('show ' + id)).text, /待复核.*|当前状态 canceled/)
  tasks[0].status = 'done'
  assert.match((await run('show ' + id, 'member')).text, /依据已核对/)
  writeFileSync(join(cwd, 'a.ts'), 'edited\n')
  assert.match((await run('show ' + id)).text, /待复核/)
  await assert.rejects(run('show ' + id, 'member'))
  git('add', 'a.ts')
  git('commit', '-qm', 'remove feature')
  assert.match((await run('show ' + id)).text, /待复核/)
  rmSync(join(cwd, 'a.ts'))
  assert.match((await run('show ' + id)).text, /已删除/)
  const project = JSON.parse(readFileSync(join(root, 'projects.json'))).projects[0]
  const saved = readFileSync(join(root, project.projectId, 'brain.json'), 'utf8')
  assert.ok(!saved.includes('canceled') && !saved.includes('当前状态'))
})

test('E3/E5: a personal decision stays pending until explicit approval and can be shared across sessions', async t => {
  const { root, cwd, run } = fixture(t)
  await assert.rejects(run('propose D7 | reason', 'member'), /member_read_only/)
  const { text } = await run('propose D7 | 由本人决定最终是否集成')
  const id = text.match(/approve ([a-f0-9-]+)@r1/)[1]
  assert.match(listed(await run('list pending')), /D7/)
  await assert.rejects(run('show ' + id, 'member'))
  await run('approve ' + id + '@r1')
  const reopened = new BrainCommands(root, { secrets: () => [] }, async () => [])
  const receipt = await reopened.run(() => ({ sessionId: 'another', role: 'orchestrator', cwd }), '/brain show ' + id)
  assert.match(receipt.text, /由本人决定最终是否集成/)
})

test('E4/E5/E7: commands check role, revision, explicit scope expansion, purge and credentials', async t => {
  const { run } = fixture(t)
  const { batch } = await run('seed', 'orchestrator')
  const id = batch.items[0].id
  for (const command of ['seed', 'projects', 'list pending', 'history ' + id, 'show ' + id, 'purge ' + id]) {
    await assert.rejects(run(command, 'member'))
  }
  const p = await run('select ' + batch.id + ' ' + id)
  await run('confirm ' + p.confirm)
  await assert.rejects(run('edit ' + id + '@r2 token=abcdef0123456789'), /credential/)
  await run('edit ' + id + '@r2 更正后的理由')
  await assert.rejects(run('revoke ' + id + '@r2'))
  await run('scope ' + id + '@r3 platform=' + (process.platform === 'linux' ? 'win32' : 'linux'))
  const expansion = await run('scope ' + id + '@r4 project')
  assert.ok(expansion.confirm)
  await run('confirm ' + expansion.confirm)
  const rank = await run('rank ' + id + '@r5 1 1 100')
  await run('confirm ' + rank.confirm)
  assert.match((await run('history ' + id)).text, /硬约束/)
  await run('revoke ' + id + '@r6')
  assert.match((await run('list active')).text, /没有匹配/)
  const purge = await run('purge ' + id)
  assert.doesNotMatch(purge.text, /更正后的理由/)
  await run('confirm ' + purge.confirm)
  await assert.rejects(run('history ' + id))
})

test('E1: task seeds require a tracked repository link, never retain live state or unrelated files', async t => {
  const { cwd } = fixture(t)
  const task = { id: 'TASK-8', key: 'ws/TASK-8', title: 'task decision', status: 'in_progress' }
  const { items } = await collectSeeds(cwd, [
    { ...task, paths: ['a.ts'] }, { ...task, key: 'ws/TASK-9', paths: ['../other.ts'] },
  ], [])
  const result = items.filter(item => item.sourceType === 'task')
  assert.equal(result.length, 1)
  assert.equal(result[0].evidenceRefs[0].task, task.key)
  assert.ok(!JSON.stringify(result).includes('in_progress'))
})

test('E2: symlink escapes and missing commits produce unknown; secret subjects are skipped', async t => {
  const { cwd, git } = fixture(t)
  writeFileSync(join(cwd, 'b.ts'), 'export {}')
  git('add', 'b.ts')
  git('commit', '-qm', 'test: runtime-credential')
  const { items, skipped } = await collectSeeds(cwd, [], ['runtime-credential'])
  assert.ok(skipped > 0)
  assert.ok(!JSON.stringify(items).includes('runtime-credential'))
  const entry = items.find(i => i.title.includes('Auto'))
  assert.equal((await verifyEvidence(cwd, { evidenceRefs: [{ ...entry.evidenceRefs[0], commit: 'a'.repeat(40) }] }, [])).state, 'unknown')
  const outside = join(cwd, '..', 'external')
  mkdirSync(outside)
  writeFileSync(join(outside, 'a.ts'), 'const auto = true\n')
  symlinkSync(outside, join(cwd, 'escape'), 'junction')
  const ref = { ...entry.evidenceRefs[0], path: 'escape/a.ts' }
  assert.equal((await verifyEvidence(cwd, { evidenceRefs: [ref] }, [])).state, 'unknown')
})

test('E2: evidence follows the lines a commit introduced, not unrelated edits elsewhere in the file', async t => {
  const { cwd, git } = fixture(t)
  writeFileSync(join(cwd, 'a.ts'), 'header()\nconst auto = true\nfooter()\n')
  git('add', 'a.ts')
  git('commit', '-qm', 'chore: surround a.ts')
  const commit = git('rev-parse', 'HEAD~1')
  const head = git('rev-parse', 'HEAD')
  const check = async ref => (await verifyEvidence(cwd, { kind: 'pointer', evidenceRefs: [ref] }, [])).state
  const pointer = { commit, path: 'a.ts', digest: createHash('sha256').update('const auto = true\n').digest('hex') }
  assert.equal(await check(pointer), 'verified')
  writeFileSync(join(cwd, 'a.ts'), 'header()\nconst auto = true\nfooter()\n// unrelated\n')
  assert.equal(await check(pointer), 'verified')
  writeFileSync(join(cwd, 'a.ts'), 'header()\nconst auto = false\nfooter()\n')
  assert.equal(await check(pointer), 'review')
  assert.equal(await check({ ...pointer, symbol: 'missingSymbol' }), 'review')
  // A ref whose commit did not touch the path vouches for the whole tracked file at that commit.
  const doc = { commit: head, path: 'docs/adr-design.md' }
  writeFileSync(join(cwd, 'docs', 'adr-design.md'), '决策：保持人工确认，避免错误提交。\n补充说明。\n')
  assert.equal(await check(doc), 'verified')
  writeFileSync(join(cwd, 'docs', 'adr-design.md'), '决策：改为自动提交。\n')
  assert.equal(await check(doc), 'review')
  git('checkout', '--', '.')
  writeFileSync(join(cwd, 'a.ts'), 'header()\nfooter()\n')
  git('commit', '-qam', 'revert: drop auto')
  assert.equal(await check(pointer), 'review')
})

test('E4: scope commands normalize platform names, reject invalid values and warn when the session is excluded', async t => {
  const { run } = fixture(t)
  const { batch } = await run('seed')
  const id = batch.items[0].id
  await run('confirm ' + (await run('select ' + batch.id + ' ' + id)).confirm)
  const alias = { win32: 'windows', darwin: 'mac' }[process.platform] ?? process.platform
  const saved = await run('scope ' + id + '@r2 platform=' + alias)
  assert.doesNotMatch(saved.text, /注意/)
  const platform = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform] ?? process.platform
  assert.ok((await run('history ' + id)).text.includes('范围 仅 ' + platform + ' ·'))
  assert.match(listed(await run('list active')), new RegExp(id.slice(0, 8)))
  await assert.rejects(run('scope ' + id + '@r3 platform=windoze'), /brain_scope_platform/)
  await assert.rejects(run('scope ' + id + '@r3 branch=bad..name'), /brain_scope_branch/)
  const narrowed = await run('scope ' + id + '@r3 platform=' + process.platform + ' branch=no-such-branch')
  assert.match(narrowed.text, /新范围不包含当前会话/)
  const other = process.platform === 'linux' ? 'win32' : 'linux'
  const expansion = await run('scope ' + id + '@r4 platform=' + other)
  assert.ok(expansion.confirm)
  assert.match(expansion.text, /新范围不包含当前会话/)
})

test('E5: a new project or store preview replaces the old one in either order', async t => {
  const { run, root } = fixture(t)
  const proposed = await run('propose 持续测试 | 保留历史')
  const id = proposed.text.match(/approve ([a-f0-9-]+)@r1/)[1]
  const project = JSON.parse(readFileSync(join(root, 'projects.json'))).projects[0].projectId
  const first = await run('purge ' + id)
  const second = await run('relink ' + project)
  await assert.rejects(run('confirm ' + first.confirm), /brain_preview_invalid/)
  assert.match((await run('show ' + id)).text, /保留历史/)
  const third = await run('purge ' + id)
  await assert.rejects(run('confirm ' + second.confirm), /brain_preview_invalid/)
  await run('confirm ' + third.confirm)
  await assert.rejects(run('show ' + id), /brain_missing/)
})

test('E5/E9: IPC derives identity from the host, rejects forged authority and never posts to a driver', async t => {
  const { root, cwd } = fixture(t)
  const original = electron.ipcMain.handle
  const remove = electron.ipcMain.removeHandler
  const handlers = {}
  const removed = []
  electron.ipcMain.handle = (channel, fn) => { handlers[channel] = fn }
  electron.ipcMain.removeHandler = channel => { removed.push(channel) }
  t.after(() => { electron.ipcMain.handle = original; electron.ipcMain.removeHandler = remove })
  const target = { kind: 'session', id: 's' }
  const info = { id: 's', cwd, sessionRole: 'orchestrator', workstreamId: 'ws', status: 'idle' }
  const agent = { role: 'swarm-member', swarmSessionId: 'sw', swarmMemberId: 'm', taskId: 'TASK-7' }
  let invalidations = 0
  const workstreamService = {
    store: {
      getWorkstream: id => ({ id, repos: [{ repoId: 'repo', rootPath: cwd }] }),
      getAgent: (ws, id) => ws === 'ws' && id === 'm' ? agent : undefined,
      isWorkstreamReadOnly: () => false,
    },
    tasks: { listTasks: () => [{ id: 'TASK-7', title: 'Auto', repoId: 'repo', status: 'done', links: [] }] },
  }
  const dispose = registerBrainIpc({ workstreamService, liveWindow: () => ({ webContents: { id: 7 } }) }, {
    root, sessions: { list: () => [info] },
    secrets: () => [], swarm: { ownerOf: () => 'ws', getMember: () => ({ id: 'm', cwd, swarmId: 'sw' }), isSessionReadOnly: () => false },
  }, () => { invalidations++ })
  assert.deepEqual(Object.keys(handlers).sort(), ['project-brain:command', 'project-brain:entries', 'project-brain:overview'])
  const overview = (extra, id = 7) => handlers['project-brain:overview']({ sender: { id } }, { target, ...extra })
  const invoke = handlers['project-brain:command']
  const entries = (extra, id = 7) => handlers['project-brain:entries']({ sender: { id } }, { target, ...extra })
  const call = (extra, id = 7) => invoke({ sender: { id } }, { text: '/brain seed', target, ...extra })
  assert.equal((await call({}, 8)).ok, false)
  for (const extra of [{ submittedAt: 1 }, { role: 'direct' }, { projectId: 'p' }, { target: { ...target, cwd } },
    { target: { kind: 'member', id: 'm', swarmId: 'sw' } }, { target: { ...target, id: 'unknown' } }]) {
    assert.equal((await call(extra)).ok, false)
  }
  info.status = 'closed'
  assert.equal((await call({})).ok, false)
  assert.equal(existsSync(root), false)
  info.status = 'idle'
  const { batch } = await call({})
  const id = batch.items.find(e => e.label.includes('Auto')).id
  const preview = await call({ text: '/brain select ' + batch.id + ' ' + id })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok((await call({ text: '/brain confirm ' + preview.confirm })).ok)
  assert.match((await call({ text: '/brain batch ' + batch.id })).error, /已经审完/)
  assert.match((await call({ text: '/brain recover registry' })).error, /无需恢复/)
  assert.ok((await call({ text: '/brain scope ' + id + '@r2 task=TASK-7' })).ok)
  assert.equal((await entries({}, 8)).ok, false)
  assert.equal((await entries({ text: '/brain list' })).ok, false)
  const picks = await entries({})
  assert.ok(picks.ok)
  const pick = picks.entries.find(e => e.id === id)
  assert.equal(pick.status, 'confirmed')
  assert.equal(pick.scopeArgs, 'task=TASK-7')
  assert.equal(pick.scope, '仅任务 TASK-7')
  const memberPicks = await entries({ target: { kind: 'member', id: 'm', swarmId: 'sw' } })
  assert.deepEqual(memberPicks.entries.map(e => e.id), [id])
  assert.equal(memberPicks.entries[0].body, undefined)
  assert.equal((await overview({}, 8)).ok, false)
  assert.equal((await overview({ text: '/brain list' })).ok, false)
  assert.equal((await overview({ target: { kind: 'member', id: 'm', swarmId: 'sw' } })).ok, false)
  const panel = await overview({})
  assert.ok(panel.ok)
  assert.equal(panel.overview.items.find(item => item.card.id === id).edit.scope.task, 'TASK-7')
  const usage = await call({ text: '/brain rank ' + id + ' 2 0 50' })
  assert.match(usage.error, /优先级 0–100/)
  assert.equal(usage.fill, '/brain rank ')
  const member = text => call({ target: { kind: 'member', id: 'm', swarmId: 'sw' }, text })
  const afterWrite = invalidations
  assert.ok(afterWrite > 0)
  await call({ text: '/brain help' })
  assert.match(listed(await member('/brain list')), /Auto/)
  assert.match((await member('/brain show ' + id)).text, /TASK-7 当前状态 done/)
  assert.equal(invalidations, afterWrite)
  agent.taskId = 'TASK-8'
  assert.equal((await member('/brain show ' + id)).ok, false)
  agent.swarmSessionId = 'another'
  assert.equal((await member('/brain list')).ok, false)
  dispose()
  assert.deepEqual(removed.sort(), ['project-brain:command', 'project-brain:entries', 'project-brain:overview'])
})

test('review: seeds capture current HEAD baseline, skip deleted paths, and support /brain verify re-baselining', async t => {
  const { root, cwd, run, git } = fixture(t)
  writeFileSync(join(cwd, 'removed.ts'), 'export const old = 1\n')
  git('add', 'removed.ts')
  git('commit', '-qm', 'feat: add removed file')
  rmSync(join(cwd, 'removed.ts'))
  writeFileSync(join(cwd, 'a.ts'), 'const auto = true\nconst evolved = 2\n')
  git('add', '-A')
  git('commit', '-qm', 'refactor: evolve a.ts and remove old file')
  const { batch } = await run('seed')
  assert.ok(!batch.items.some(e => e.label.includes('removed.ts')))
  const autoItem = batch.items.find(e => e.label.includes('Auto'))
  assert.ok(autoItem)
  const preview = await run('select ' + batch.id + ' ' + autoItem.id)
  await run('confirm ' + preview.confirm)
  const initialShow = await run('show ' + autoItem.id)
  assert.match(initialShow.text, /依据已核对/)
  assert.match(listed(await run('list', 'member')), /Auto/)
  // Edits outside the lines the commit introduced keep the pointer verified.
  writeFileSync(join(cwd, 'a.ts'), 'const auto = true\nconst evolved = 3\n')
  git('add', 'a.ts')
  git('commit', '-qm', 'feat: further evolve a.ts')
  assert.match((await run('show ' + autoItem.id)).text, /依据已核对[\s\S]*另有改动/)
  assert.match(listed(await run('list', 'member')), /Auto/)
  writeFileSync(join(cwd, 'a.ts'), 'const auto = false\nconst evolved = 3\n')
  git('add', 'a.ts')
  git('commit', '-qm', 'feat: change the anchored line')
  assert.match((await run('show ' + autoItem.id)).text, /待复核/)
  await assert.rejects(run('show ' + autoItem.id, 'member'))
  await run('verify ' + autoItem.id + '@r2')
  assert.match((await run('show ' + autoItem.id)).text, /依据已核对/)
  assert.match((await run('show ' + autoItem.id, 'member')).text, /依据已核对/)
  for (const bad of ['show', 'show ' + autoItem.id + '@r3', 'history', 'history ' + autoItem.id + '@r3', 'purge', 'purge ' + autoItem.id + '@r3']) {
    await assert.rejects(run(bad), /brain_usage/)
  }
  const shared = new BrainProjects(root, { secrets: () => [] })
  const sharedCommands = new BrainCommands(shared, { secrets: () => [] }, async () => [])
  const viaShared = await sharedCommands.run(() => ({ sessionId: 's2', role: 'direct', cwd }), '/brain show ' + autoItem.id)
  assert.match(viaShared.text, /Auto/)
})

test('review: IPC broadcasts project-brain:invalidate on revoke and purge with shared BrainProjects', async t => {
  const { root, cwd } = fixture(t)
  const original = electron.ipcMain.handle
  const remove = electron.ipcMain.removeHandler
  let invoke
  const sent = []
  electron.ipcMain.handle = (channel, fn) => { if (channel === 'project-brain:command') invoke = fn }
  electron.ipcMain.removeHandler = () => {}
  t.after(() => { electron.ipcMain.handle = original; electron.ipcMain.removeHandler = remove })
  const projects = new BrainProjects(root, { secrets: () => [] })
  const dispose = registerBrainIpc({
    liveWindow: () => ({
      isDestroyed: () => false,
      webContents: { id: 7, isDestroyed: () => false, send: channel => sent.push(channel) },
    }),
  }, {
    projects, sessions: { list: () => [{ id: 's', cwd, sessionRole: 'direct', status: 'idle' }] },
    secrets: () => [], swarm: { ownerOf: () => null, getMember: () => undefined, isSessionReadOnly: () => false },
  })
  const call = text => invoke({ sender: { id: 7 } }, { target: { kind: 'session', id: 's' }, text })
  const proposed = await call('/brain propose D9 | reason')
  const id = proposed.text.match(/approve ([a-f0-9-]+)@r1/)[1]
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok((await call('/brain approve ' + id + '@r1')).ok)
  const invalidated = () => sent.filter(channel => channel === 'project-brain:invalidate')
  // Every write tells list views to reload; only revoke and purge drop receipts and quotes.
  assert.deepEqual(sent, ['project-brain:changed', 'project-brain:changed'])
  await call('/brain list')
  assert.equal(sent.length, 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  const revoked = await call('/brain revoke ' + id + '@r2')
  assert.equal(revoked.cleared, true)
  assert.deepEqual(invalidated(), ['project-brain:invalidate'])
  await new Promise(resolve => setTimeout(resolve, 10))
  const purge = await call('/brain purge ' + id)
  await new Promise(resolve => setTimeout(resolve, 10))
  const purged = await call('/brain confirm ' + purge.confirm)
  assert.equal(purged.cleared, true)
  assert.deepEqual(invalidated(), ['project-brain:invalidate', 'project-brain:invalidate'])
  dispose()
})

test('UX: short ID prefixes resolve uniquely and receipts carry the same commands as buttons', async t => {
  const { run } = fixture(t)
  const proposed = await run('propose 短 ID | 按钮只是命令的快捷方式')
  const short = proposed.text.match(/approve ([a-f0-9-]+)@r1/)[1]
  assert.equal(short.length, 8)
  assert.deepEqual(proposed.actions.map(a => a.label), ['批准', '驳回'])
  const reject = proposed.actions.find(a => a.label === '驳回')
  assert.equal(reject.confirm, '确认驳回')
  const full = proposed.actions[0].command.match(/approve ([a-f0-9-]{36})@r1$/)[1]
  assert.ok(full.startsWith(short))
  await assert.rejects(run('show ' + short.slice(0, 5)), /brain_usage/)
  await assert.rejects(run('show ffffff'.replace('ffffff', short[0] === 'f' ? '000000' : 'ffffff')), /brain_missing/)
  assert.match((await run('show ' + short.toUpperCase())).text, /按钮只是命令的快捷方式/)
  // Running the button's command is the same submission as typing it.
  assert.match((await run(proposed.actions[0].command.slice('/brain '.length))).text, /已保存/)
  const shown = await run('show ' + short)
  const labels = shown.actions.map(a => a.label)
  assert.deepEqual(labels, ['引用到下一条消息', '撤销', '设为全局偏好…', '历史'])
  assert.equal(shown.actions[1].confirm, '确认撤销')
  assert.equal(shown.actions[1].command, '/brain revoke ' + full + '@r2')
  assert.equal((await run(shown.actions[0].command.slice('/brain '.length))).quote.id, full)
  const list = await run('list active')
  assert.equal(list.rows.length, 1)
  assert.deepEqual(list.rows[0].actions, [{ label: '查看', command: '/brain show ' + full }])
  assert.equal((await run('show ' + short, 'member')).actions, undefined)
  const { batch } = await run('seed')
  const item = batch.items[0]
  const pending = await run('show ' + item.id.slice(0, 8))
  assert.deepEqual(pending.actions[0], { label: '打开批次', command: '/brain batch ' + batch.id })
  assert.equal((await run('batch ' + batch.id.slice(0, 8))).batch.id, batch.id)
  const preview = await run('select ' + batch.id.slice(0, 8) + ' ' + item.id.slice(0, 8))
  assert.ok(preview.confirm)
  assert.equal(preview.actions, undefined)
  await run('confirm ' + preview.confirm)
  assert.match(listed(await run('list active')), new RegExp(item.id.slice(0, 8)))
})

test('UX: an ambiguous prefix asks for more digits, and members never learn about other matches', () => {
  const ids = ['abcdef01-0000-4000-8000-000000000000', 'abcdef02-0000-4000-8000-000000000000']
  assert.throws(() => resolveBrainId('abcdef', ids), /brain_ambiguous_id/)
  assert.throws(() => resolveBrainId('abcdef', ids, true), /brain_missing/)
  assert.equal(resolveBrainId('abcdef02', ids), ids[1])
  assert.equal(resolveBrainId(ids[0], []), ids[0])
  assert.throws(() => resolveBrainId('abc', ids), /brain_usage/)
})

test('UX: cached evidence facts still follow HEAD moves and working tree edits', async t => {
  const { cwd, git } = fixture(t)
  const commit = git('rev-parse', 'HEAD')
  const check = async () => (await verifyEvidence(cwd, { kind: 'pointer', evidenceRefs: [{ commit, path: 'a.ts' }] }, [])).state
  assert.equal(await check(), 'verified')
  assert.equal(await check(), 'verified')
  git('checkout', '-q', 'HEAD~1')
  assert.equal(await check(), 'review')
  git('checkout', '-q', '-')
  assert.equal(await check(), 'verified')
  writeFileSync(join(cwd, 'a.ts'), 'const auto = false\n')
  assert.equal(await check(), 'review')
})

test('UX: natural input, search, typo hints, optional revisions and structured cards', async t => {
  const { run } = fixture(t)
  const wait = () => new Promise(resolve => setTimeout(resolve, 5))
  const remembered = await run('记住：发布前必须跑 E2E。否则 worktree 回归会漏掉')
  assert.equal(remembered.card.title, '发布前必须跑 E2E')
  assert.equal(remembered.card.body, '发布前必须跑 E2E。否则 worktree 回归会漏掉')
  assert.equal(remembered.card.statusLabel, '待审')
  assert.equal(remembered.card.scope, '全项目')
  assert.equal(remembered.card.source, '本人提出')
  assert.match(remembered.notice, /批准前不会提供给模型/)
  const id = remembered.card.id
  await wait()
  assert.equal((await run('remember use pnpm | lockfile is pnpm')).card.title, 'use pnpm')
  await wait()
  // No @rN: the latest revision the person can see.
  const approved = await run('approve ' + remembered.card.short)
  assert.match(approved.text, /已保存/)
  assert.match(approved.notice, /已批准/)
  assert.equal(approved.card.statusLabel, '已确认')
  assert.equal(approved.card.revision, 2)
  await wait()
  const found = await run('E2E')
  assert.equal(found.rows.length, 1)
  assert.equal(found.rows[0].card.id, id)
  assert.equal(found.rows[0].card.body, undefined)
  assert.match(found.notice, /找到 1 条/)
  assert.deepEqual((await run('search worktree 回归')).rows.map(row => row.card.id), [id])
  const none = await run('不存在的话题')
  assert.equal(none.rows, undefined)
  assert.deepEqual(none.actions, [{ label: '记住这句话', command: '/brain 记住：不存在的话题', fill: true }])
  const memberSearch = await run('E2E', 'member')
  assert.equal(memberSearch.rows.length, 1)
  assert.equal(memberSearch.actions, undefined)
  const typo = await run('aprove ' + id.slice(0, 8))
  assert.match(typo.text, /你是不是想用 \/brain approve/)
  assert.deepEqual(typo.actions[0], { label: '改成 /brain approve', command: '/brain approve ' + id.slice(0, 8), fill: true })
  const shown = await run('show ' + id.slice(0, 8))
  assert.equal(shown.card.evidence.state, 'verified')
  assert.equal(shown.card.evidence.label, '依据已核对')
  assert.deepEqual(shown.edits.map(a => a.label), ['改正文', '改标题', '改范围', '调优先级'])
  assert.ok(shown.edits.every(a => a.fill))
  assert.equal(shown.edits[2].command, '/brain scope ' + id.slice(0, 8) + '@r2 project')
  assert.equal(shown.edits[3].command, '/brain rank ' + id.slice(0, 8) + '@r2 0 0 0')
  assert.equal((await run('show ' + id.slice(0, 8), 'member')).edits, undefined)
  await wait()
  const scoped = await run('scope ' + id.slice(0, 8) + ' branch=main platform=windows')
  assert.match(scoped.notice, /范围已更新/)
  assert.equal(scoped.card.scope, '仅 main 分支 · 仅 Windows')
  const history = await run('history ' + id.slice(0, 8))
  assert.match(history.notice, /共 3 版/)
  assert.deepEqual(history.rows.map(row => row.card.revision), [3, 2, 1])
  // A stale explicit revision is still refused.
  await wait()
  await assert.rejects(run('revoke ' + id.slice(0, 8) + '@r2'), /brain_stale|brain_invalid_change/)
  await assert.rejects(run('rank ' + id.slice(0, 8) + ' 9'), /brain_usage_rank/)
  await assert.rejects(run('propose'), /brain_usage_propose/)
  await assert.rejects(run('记住'), /brain_usage_propose/)
  await assert.rejects(run('记住：只记一条', 'member'), /member_read_only/)
})

test('UX: parseBrainCommand separates subcommands, remember phrases, typos and searches', () => {
  assert.deepEqual(parseBrainCommand('/brain'), { action: 'help', args: '' })
  assert.deepEqual(parseBrainCommand('/brain LIST pending'), { action: 'list', args: 'pending' })
  assert.equal(parseBrainCommand('/brain 记住 用 pnpm').proposal.title, '用 pnpm')
  assert.equal(parseBrainCommand('/brain 记下：A | B').proposal.body, 'B')
  assert.equal(parseBrainCommand('/brain shwo abc').unknown.suggestion, 'show')
  assert.deepEqual(parseBrainCommand('/brain pnpm 缓存'), { action: 'search', args: 'pnpm 缓存' })
  assert.equal(isBrainWrite('/brain 记住：x'), true)
  assert.equal(isBrainWrite('/brain 缓存'), false)
  assert.equal(isBrainWrite('/brain approve abcdef12'), true)
  assert.throws(() => parseBrainCommand('/brainx'), /brain_usage/)
})

test('panel: overview lists entries newest first with counts, evidence, actions and edit values; reads never register', async t => {
  const { root, cwd, run, service } = fixture(t)
  const view = (role = 'direct') => service.overview(() => ({ sessionId: 's', role, cwd }))
  const fresh = await view()
  assert.equal(fresh.status, 'new')
  assert.deepEqual(fresh.counts, { active: 0, pending: 0, review: 0, idle: 0, all: 0 })
  assert.equal(existsSync(root), false)
  await assert.rejects(view('member'), /member_read_only/)
  const { batch } = await run('seed')
  const id = batch.items.find(e => e.label.includes('Auto')).id
  await run('confirm ' + (await run('select ' + batch.id + ' ' + id)).confirm)
  const proposed = await run('propose 发布前跑 E2E | 防止回归')
  const pendingId = proposed.card.id
  let overview = await view()
  assert.equal(overview.status, 'ready')
  assert.equal(overview.items[0].card.id, pendingId)
  assert.equal(overview.counts.pending, 1)
  assert.equal(overview.counts.review, 0)
  assert.equal(overview.counts.all, overview.items.length)
  assert.equal(overview.counts.active, overview.items.filter(item => item.active).length)
  const auto = overview.items.find(item => item.card.id === id)
  assert.equal(auto.active, true)
  assert.equal(auto.card.evidence.state, 'verified')
  assert.match(auto.edit.ref, /^[0-9a-f]{8,}@r2$/)
  assert.deepEqual(auto.edit.scope, {})
  assert.equal(auto.edit.hardConstraint, false)
  const pending = overview.items.find(item => item.card.id === pendingId)
  assert.deepEqual(pending.actions.map(a => a.label), ['批准', '驳回'])
  assert.equal(pending.edit, undefined)
  assert.equal(pending.card.body, '防止回归')
  assert.ok(overview.items.every(item => !item.actions.some(a => a.command.startsWith('/brain quote '))))
  assert.ok(overview.items.some(item => item.card.status === 'rejected'))
  writeFileSync(join(cwd, 'a.ts'), 'edited\n')
  overview = await view()
  assert.equal(overview.counts.review, 1)
  const changed = overview.items.find(item => item.card.id === id)
  assert.equal(changed.review, true)
  assert.ok(changed.actions.some(a => a.label === '以当前文件为新基线'))
})

test('P3: the person\'s own layer holds preferences that reach every project only after their approval', async t => {
  const { root, cwd, run, service } = fixture(t)
  const invalidated = []
  let now = 5000
  const options = { secrets: () => [], clock: () => ++now }
  const commands = new BrainCommands(root, options, async () => [], change => invalidated.push(change))
  const at = (dir, session = 's') => (text, role = 'direct') => commands.run(() => ({ sessionId: session, role, cwd: dir }), '/brain ' + text)
  const here = at(cwd)
  const reader = new BrainReader(root, options, async () => [])
  const index = dir => reader.index(() => ({ sessionId: 'r', role: 'direct', cwd: dir }), '随便聊聊', { kind: 'first' }, true)

  // A second, unrelated repository.
  const other = join(cwd, '..', 'other')
  mkdirSync(other)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], { cwd: other, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q')
  writeFileSync(join(other, 'b.ts'), 'export {}\n')
  git('add', 'b.ts')
  git('commit', '-qm', 'init')
  const there = at(other, 's2')

  assert.equal(isBrainWrite('/brain me'), false)
  assert.equal(isBrainWrite('/brain me approve abcdef12'), true)
  assert.equal(isBrainWrite('/brain me 记住：回答用中文'), true)
  assert.equal(isBrainWrite('/brain global abcdef12'), true)
  assert.match((await here('me')).text + JSON.stringify((await here('me')).rows ?? []), /没有匹配|\[\]/)

  const created = await here('me 记住：回答一律用中文，代码注释用英文')
  assert.match(created.notice, /待审的全局偏好/)
  assert.deepEqual([created.card.scope, created.card.flags[0], created.card.kind, created.card.status], ['所有项目', '全局偏好', '偏好', 'pending'])
  assert.ok(created.actions.every(action => action.command.startsWith('/brain me ')))
  const id = created.card.id
  assert.equal(await index(cwd), '', 'a pending preference reaches no model')
  // Members, typos and unsupported actions cannot touch the layer; project commands do not see it.
  await assert.rejects(here('me approve ' + id, 'member'), /member_read_only/)
  for (const bad of ['me seed', 'me quote ' + id, 'me scope ' + id + ' branch=main', 'me rank ' + id + ' 1 1 9', 'me me', 'me help']) {
    await assert.rejects(here(bad), /brain_user_layer_action/, bad)
  }
  await assert.rejects(here('approve ' + id), /brain_usage_approve/)

  await here('me approve ' + id.slice(0, 8))
  assert.deepEqual(invalidated.at(-1) ?? null, null, 'approval invalidates nothing already read')
  for (const dir of [cwd, other]) {
    await at(dir, dir)('记住：占位决策')
    const text = await index(dir)
    assert.match(text, /\["[0-9a-f]{8}","preference","回答一律用中文，代码注释用英文","all-projects"\]/, dir)
  }
  // An unbound repository stays untouched: reading never registers a project.
  const listed = await there('me')
  assert.equal(listed.rows.length, 1)
  assert.ok(listed.rows[0].actions.every(action => action.command.startsWith('/brain me ')))
  const overview = await commands.overview(() => ({ sessionId: 's2', role: 'direct', cwd: other }))
  const row = overview.items[0]
  assert.deepEqual([row.global, row.active, row.card.scope], [true, true, '所有项目'])
  assert.deepEqual(row.actions.map(action => action.command), ['/brain me revoke ' + id + '@r2'])
  assert.equal(overview.counts.active, 1)

  // Promotion copies a project entry as a pending preference; evidence-bound or scoped entries stay put.
  const project = await here('记住：评审意见先给结论再给理由')
  await here('approve ' + project.card.id)
  const shown = await here('show ' + project.card.id)
  assert.ok(shown.actions.some(action => action.command === '/brain global ' + project.card.id))
  const copied = await here('global ' + project.card.id.slice(0, 8))
  assert.match(copied.notice, /待审的全局偏好/)
  assert.notEqual(copied.card.id, project.card.id)
  assert.deepEqual(copied.actions.map(action => action.command.split(' ').slice(0, 3).join(' ')), ['/brain me approve', '/brain me reject'])
  assert.doesNotMatch(await index(other), /评审意见/)
  await there('me approve ' + copied.card.id)
  assert.match(await index(other), /评审意见先给结论再给理由/)
  assert.match((await here('global ' + project.card.id)).notice, /已有相同条目/)
  await here('scope ' + project.card.id + ' branch=main')
  await assert.rejects(here('global ' + project.card.id), /brain_global_ineligible/)
  const pendingOnly = await here('记住：还没批准的想法')
  await assert.rejects(here('global ' + pendingOnly.card.id), /brain_global_ineligible/)

  // Edits, revocation and a hard purge go through the same person checks, with invalidation for every project.
  await here('me edit ' + id + ' 回答用中文')
  assert.deepEqual(invalidated.at(-1), { id })
  await there('me revoke ' + id)
  assert.doesNotMatch(await index(cwd), /回答一律用中文/)
  const preview = await there('me purge ' + id)
  assert.ok(preview.confirm)
  await there('confirm ' + preview.confirm)
  assert.doesNotMatch(readFileSync(join(root, USER_LAYER_ID, 'brain.json'), 'utf8'), /回答/)
  assert.equal((await service.run(() => ({ sessionId: 'x', role: 'direct', cwd }), '/brain projects')).text.includes(USER_LAYER_ID), false)
  assert.ok(run)
})

test('UX: preview codes are six typable characters, and a candidate can be reworded as it is approved', async t => {
  const { run } = fixture(t)
  const made = await run('记住：发布前跑一遍 E2E')
  const id = made.card.id
  await assert.rejects(run('approve ' + id + ' 没有分隔符'), /brain_usage_approve/)
  await assert.rejects(run('approve ' + id + ' | '), /brain_usage_approve/)
  await assert.rejects(run('approve ' + id + ' ghp_' + 'X'.repeat(40) + ' |'), /credential/)
  const approved = await run('approve ' + id.slice(0, 8) + ' 发布前必须跑 E2E | 因为上次漏跑导致回滚\n第二行')
  assert.match(approved.notice, /已按你的修改批准/)
  assert.deepEqual([approved.card.status, approved.card.revision, approved.card.title, approved.card.body],
    ['confirmed', 2, '发布前必须跑 E2E', '因为上次漏跑导致回滚\n第二行'])
  // History keeps the candidate exactly as it was proposed.
  const history = await run('history ' + id)
  assert.equal(history.rows.at(-1).card.title, '发布前跑一遍 E2E')
  await assert.rejects(run('approve ' + id + ' 再改 | 一次'), /brain_pending_required|brain_stale/)
  // Either side may be left empty to keep the original wording.
  const second = await run('记住：评审先看测试')
  const kept = await run('approve ' + second.card.id + ' | 测试说明了意图')
  assert.deepEqual([kept.card.title, kept.card.body], [second.card.title, '测试说明了意图'])

  const preview = await run('purge ' + id)
  assert.match(preview.confirm, /^[A-HJKMNP-Z2-9]{6}$/)
  await assert.rejects(run('confirm ' + (preview.confirm[0] === 'A' ? 'B' : 'A') + preview.confirm.slice(1)), /brain_preview_invalid/)
  // Case and stray spaces do not matter; the code still works once only.
  await run('confirm  ' + preview.confirm.toLowerCase() + ' ')
  await assert.rejects(run('confirm ' + preview.confirm), /brain_preview_invalid/)
  await assert.rejects(run('show ' + id), /brain_missing/)
})

test('UX: rewrite changes title and body in one revision, in a project and in the person\'s own layer', async t => {
  const { run } = fixture(t)
  const made = await run('记住：发布前跑 E2E')
  const id = made.card.id
  await assert.rejects(run('rewrite ' + id + ' 新标题 | 新正文'), /brain_confirmed_required/)
  await run('approve ' + id)
  for (const bad of ['rewrite ' + id, 'rewrite ' + id + ' 没有分隔符', 'rewrite ' + id + ' | ']) await assert.rejects(run(bad), /brain_usage_rewrite/, bad)
  const both = await run('rewrite ' + id.slice(0, 8) + ' 发布前必须跑 E2E | 上次漏跑导致回滚')
  assert.deepEqual([both.card.revision, both.card.title, both.card.body, both.notice], [3, '发布前必须跑 E2E', '上次漏跑导致回滚', '内容已更新'])
  assert.equal(both.cleared, true)
  const titleOnly = await run('rewrite ' + id + ' 发布前跑两遍 E2E |')
  assert.deepEqual([titleOnly.card.revision, titleOnly.card.title, titleOnly.card.body], [4, '发布前跑两遍 E2E', '上次漏跑导致回滚'])
  const bodyOnly = await run('rewrite ' + id + ' | 两次都要过')
  assert.deepEqual([bodyOnly.card.revision, bodyOnly.card.title, bodyOnly.card.body], [5, '发布前跑两遍 E2E', '两次都要过'])
  assert.equal(isBrainWrite('/brain rewrite ' + id + ' a | b'), true)
  assert.equal(isBrainWrite('/brain me rewrite ' + id + ' a | b'), true)

  const mine = await run('me 记住：回答用中文')
  await run('me approve ' + mine.card.id)
  const rewritten = await run('me rewrite ' + mine.card.id + ' 回答一律用中文 | 代码注释用英文')
  assert.deepEqual([rewritten.card.title, rewritten.card.body, rewritten.card.scope], ['回答一律用中文', '代码注释用英文', '所有项目'])
})

test('seed quality: written decisions first, commit reasons instead of bare subjects, routine commits skipped', async t => {
  const { cwd, git } = fixture(t)
  const commit = (file, text, ...message) => {
    writeFileSync(join(cwd, file), text)
    git('add', file)
    git('commit', '-q', ...message.flatMap(part => ['-m', part]))
  }
  commit('docs/adr-design.md', [
    '# 设计', '', '决策：保持人工确认，避免错误提交。', '- **取舍**：先做本地存储，暂不引入 SQLite。',
    '否决：自动合并分支，因为会绕过评审。', '理由：第四条不应被收录，因为每份文档最多三条。', '决策：见 AGENTS.md 的通用规则。',
  ].join('\n'), 'docs: record decisions')
  commit('b.ts', 'export const b = 1\n', 'fix(export): write to a per-run directory',
    'Concurrent exports overwrote each other in the shared temp file.', 'Co-Authored-By: Someone <s@example.test>')
  commit('c.ts', 'export const c = 1\n', 'chore: bump deps')
  commit('d.ts', 'export const d = 1\n', 'feat(ui): compact toolbar')
  // A merge with no body of its own speaks through the branch it merged.
  git('checkout', '-q', '-b', 'side')
  commit('e.ts', 'export const e = 1\n', 'feat(cache): bounded LRU', 'Unbounded growth exhausted memory on long sessions.')
  git('checkout', '-q', '-')
  git('merge', '-q', '--no-ff', 'side', '-m', 'merge(cache): bounded LRU')

  const { items, skipped } = await collectSeeds(cwd, [], [])
  const docs = items.filter(item => item.sourceType === 'document')
  assert.deepEqual(docs.map(item => item.title), ['保持人工确认，避免错误提交。', '先做本地存储，暂不引入 SQLite。', '自动合并分支，因为会绕过评审。'])
  assert.match(docs[1].body, /^- \*\*取舍\*\*：先做本地存储，暂不引入 SQLite。\n出自 docs\/adr-design\.md$/)
  assert.deepEqual(items.slice(0, 3).map(item => item.sourceType), ['document', 'document', 'document'])
  const lead = title => items.find(item => item.sourceType === 'git' && item.title === title)
  assert.equal(lead('fix(export): write to a per-run directory').body, 'Concurrent exports overwrote each other in the shared temp file.')
  assert.equal(lead('merge(cache): bounded LRU').body, 'Unbounded growth exhausted memory on long sessions.')
  assert.equal(lead('feat(ui): compact toolbar').body, '历史变更线索 · feat(ui): compact toolbar')
  assert.equal(lead('chore: bump deps'), undefined)
  assert.ok(skipped >= 1)
  assert.ok(!JSON.stringify(items).includes('Co-Authored-By'))
  assert.ok(items.every(item => item.evidenceRefs.length === 1 && !item.hardConstraint && !item.alwaysOn))
})

test('the person\'s preferences travel as an exported JSON and arrive as pending candidates', async t => {
  const a = fixture(t)
  const b = fixture(t)
  assert.match((await a.run('me export')).text, /还没有已批准的全局偏好/)
  for (const text of ['回答一律用中文', '提交信息用英文 | 团队约定']) {
    const made = await a.run('me 记住：' + text)
    await a.run('me approve ' + made.card.id)
  }
  await a.run('me 记住：还没批准的不导出')
  const exported = await a.run('me export')
  assert.match(exported.notice, /已导出 2 条/)
  const file = JSON.parse(exported.copy)
  assert.deepEqual([file.kind, file.version, file.entries.length], ['ahastudio-preferences', 1, 2])
  assert.deepEqual(file.entries.find(e => e.title === '提交信息用英文'), { title: '提交信息用英文', body: '团队约定' })
  assert.ok(!exported.copy.includes('还没批准'))
  // Only the person's own layer travels, and only the person can move it.
  await assert.rejects(a.run('export'), /brain_usage_export/)
  await assert.rejects(a.run('import ' + exported.copy), /brain_usage_import/)
  await assert.rejects(a.run('me export', 'member'), /member_read_only/)

  const imported = await b.run('me import ' + exported.copy)
  assert.match(imported.notice, /已导入 2 条待审偏好。逐条批准后才会生效。/)
  assert.equal(isBrainWrite('/brain me import ' + exported.copy), true)
  const pending = await b.run('me list pending')
  assert.equal(pending.rows.length, 2)
  assert.ok(pending.rows.every(row => row.card.status === 'pending' && row.card.kind === '偏好'))
  assert.match((await b.run('me export')).text, /还没有已批准的全局偏好/, 'nothing imported is in effect yet')
  assert.match((await b.run('me import ' + exported.copy)).notice, /已导入 0 条待审偏好，另有 2 条已存在/)
  for (const bad of ['not json', '{"kind":"other","version":1,"entries":[]}', JSON.stringify({ ...file, entries: [] }),
    JSON.stringify({ ...file, entries: [{ title: 'x', body: 'y', hardConstraint: true }] }), JSON.stringify({ ...file, extra: 1 })]) {
    await assert.rejects(b.run('me import ' + bad), /brain_import_invalid/, bad)
  }
  await assert.rejects(b.run('me import ' + JSON.stringify({ ...file, entries: [{ title: 'token', body: 'ghp_' + 'X'.repeat(40) }] })), /credential/)
})

test('imported preferences can be approved together after one preview; model proposals never ride along', async t => {
  const a = fixture(t)
  const { root, cwd, run } = fixture(t)
  await assert.rejects(run('approve all'), /brain_usage_approve/)
  assert.match((await run('me approve all')).text, /没有可以整批批准的待审偏好/)
  for (const text of ['回答一律用中文', '提交信息用英文', '评审先给结论']) {
    await a.run('me approve ' + (await a.run('me 记住：' + text)).card.id)
  }
  const imported = await run('me import ' + (await a.run('me export')).copy)
  assert.deepEqual(imported.actions.map(action => action.command), ['/brain me list pending', '/brain me approve all'])
  // A model's cross-project proposal waits beside them and must stay pending.
  const projects = new BrainProjects(root, { secrets: () => [], clock: () => Date.now() })
  const proposed = projects.user().propose({ kind: 'preference', title: '模型提议的偏好', body: '模型写的', scope: {}, tags: [],
    evidenceRefs: [], sourceType: 'agent', sourceId: '对话模型' }, 'agent:session:s')
  const fresh = new BrainCommands(root, { secrets: () => [] }, async () => [])
  const go = (text, role = 'direct', session = 's9') => fresh.run(() => ({ sessionId: session, role, cwd }), '/brain ' + text)
  await assert.rejects(go('me approve all', 'member'), /member_read_only/)

  const preview = await go('me approve all')
  assert.match(preview.confirm, /^[A-HJKMNP-Z2-9]{6}$/)
  assert.match(preview.text, /批准以下 3 条你自己写的或导入的偏好/)
  for (const title of ['回答一律用中文', '提交信息用英文', '评审先给结论']) assert.ok(preview.text.includes(title), title)
  assert.ok(!preview.text.includes('模型提议的偏好'))
  // Another session cannot spend the code, and a candidate added after the preview is not swept in.
  await assert.rejects(go('confirm ' + preview.confirm, 'direct', 'other'), /brain_preview_invalid/)
  const late = await go('me 记住：预览之后才写的')
  await go('confirm ' + preview.confirm)
  const rows = (await go('me list all')).rows.map(row => [row.card.title, row.card.status])
  assert.deepEqual(rows.filter(([, status]) => status === 'confirmed').map(([title]) => title).sort(), ['回答一律用中文', '提交信息用英文', '评审先给结论'].sort())
  assert.deepEqual(rows.filter(([, status]) => status === 'pending').map(([title]) => title).sort(), ['模型提议的偏好', '预览之后才写的'].sort())
  assert.ok(proposed && late.card.id)
  await assert.rejects(go('confirm ' + preview.confirm), /brain_preview_invalid/)
  // Editing one of them between preview and confirmation voids the whole preview.
  const again = await go('me approve all')
  await go('me reject ' + late.card.id)
  await assert.rejects(go('confirm ' + again.confirm), /brain_invalid_selection|brain_stale/)
})

function changeFixture(t, readTasks) {
  const base = fixture(t)
  let now = 5000
  const options = { secrets: () => [], clock: () => ++now, changes: true }
  const invalidations = []
  const projects = new BrainProjects(base.root, options)
  const service = new BrainCommands(projects, options, async () => readTasks ? readTasks(base.tasks) : base.tasks,
    change => invalidations.push(change))
  const run = (text, role = 'direct') => service.run(() => ({ sessionId: 's', role, cwd: base.cwd }), '/brain ' + text)
  const store = async () => projects.open(base.cwd, false)
  const confirmed = async (text = 'propose 导出目录 | 按项目分目录') => {
    const proposed = await run(text)
    const command = proposed.actions[0].command
    await run(command.slice('/brain '.length))
    return command.match(/approve ([a-f0-9-]{36})@r1$/)[1]
  }
  const propose = async (id, patch, revision = 2) => (await store()).proposeChange({ action: 'update', target: { id, revision }, patch,
    reason: '本人说同项目任务也要隔离', basis: 'user_decision' }, { key: 'agent:session:m', label: '对话模型' }, 5).id
  return { ...base, projects, service, run, store, confirmed, propose, invalidations }
}

test('A3: the panel and the project list do not migrate a store with the switch on', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const file = join(h.root, (await h.store()).id, 'brain.json')
  const legacy = readFileSync(file, 'utf8')
  // A later process opens the store fresh, as after an upgrade with the switch just turned on.
  const projects = new BrainProjects(h.root, { secrets: () => [], changes: true })
  const fresh = new BrainCommands(projects, { secrets: () => [] }, async () => h.tasks)
  const panel = await fresh.overview(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }))
  assert.ok(panel.items.some(item => item.card.id === id))
  assert.equal(projects.list().length, 1)
  await fresh.run(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }), '/brain show ' + id)
  assert.equal(readFileSync(file, 'utf8'), legacy)
  assert.equal(JSON.parse(legacy).version, 1)
})

test('A3: a change proposal is shown, approved once and invalidates quotes of its target', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const pid = await h.propose(id, { body: '按项目和任务分目录' })
  const shown = await h.run('show ' + pid.slice(0, 8))
  assert.equal(shown.change.id, pid)
  assert.deepEqual([shown.change.status, shown.change.revision, shown.change.target.id], ['pending', 2, id])
  assert.deepEqual(shown.change.before, { title: '导出目录', body: '按项目分目录' })
  assert.deepEqual(shown.change.after, { title: '导出目录', body: '按项目和任务分目录' })
  assert.equal(shown.change.basis, '模型判断为本人决定')
  assert.match(shown.text, /新正文：按项目和任务分目录/)
  assert.deepEqual(shown.actions.map(a => a.label), ['采纳', '驳回', '查看原条目'])
  assert.equal(shown.actions[0].command, '/brain approve ' + pid + '@r2')
  assert.equal(shown.edits[0].command, '/brain approve ' + pid.slice(0, 8) + '@r2 导出目录 | 按项目和任务分目录')
  assert.equal(h.invalidations.length, 0)
  const pending = await h.run('list pending')
  assert.ok(pending.rows.some(row => row.actions[0].command === '/brain show ' + pid))
  const approved = await h.run(shown.actions[0].command.slice('/brain '.length))
  assert.match(approved.notice, /已采纳修改/)
  assert.deepEqual([approved.card.revision, approved.card.body], [3, '按项目和任务分目录'])
  assert.equal(approved.cleared, true)
  assert.deepEqual(h.invalidations, [{ projectId: (await h.store()).id, id }])
  await assert.rejects(h.run(shown.actions[0].command.slice('/brain '.length)), /brain_change_decided/)
  const after = await h.run('show ' + pid.slice(0, 8))
  assert.deepEqual([after.change.status, after.change.before.body, after.change.after.body], ['applied', '按项目分目录', '按项目和任务分目录'])
  assert.deepEqual(after.actions.map(a => a.label), ['查看原条目'])
  assert.equal((await h.store()).history(id).length, 3)
})

test('A3: the person may reword a change, or reject it with a reason that keeps the entry', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const reworded = await h.propose(id, { body: '按项目和任务分目录' })
  await h.run('approve ' + reworded.slice(0, 8) + ' | 按项目、任务和日期分目录')
  const entry = (await h.store()).history(id).at(-1)
  assert.deepEqual([entry.title, entry.body, entry.revision], ['导出目录', '按项目、任务和日期分目录', 3])
  const rejected = await h.propose(id, { title: '导出路径' }, 3)
  await assert.rejects(h.run('reject ' + rejected + ' ' + '长'.repeat(201)), /brain_invalid_change/)
  const receipt = await h.run('reject ' + rejected + ' 标题已经够清楚')
  assert.match(receipt.notice, /原条目不变/)
  assert.equal(receipt.cleared, undefined)
  assert.equal(receipt.change.note, '驳回原因：标题已经够清楚')
  assert.equal(h.invalidations.length, 1)
  assert.equal((await h.store()).history(id).length, 3)
})

test('A3: a card shown before its target moved cannot act; a wording change makes it stale', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const pid = await h.propose(id, { body: '按项目和任务分目录' })
  const button = (await h.run('show ' + pid)).actions[0].command.slice('/brain '.length)
  await h.run('retitle ' + id + '@r2 导出目录规则')
  await assert.rejects(h.run(button), /brain_stale/)
  const fresh = await h.run('show ' + pid)
  assert.equal(fresh.change.revision, 3)
  assert.equal(fresh.change.before.title, '导出目录规则')
  const other = await h.propose(id, { body: '另一种分法' }, 3)
  await h.run('approve ' + pid)
  await assert.rejects(h.run('approve ' + other), /brain_change_stale/)
  const stale = await h.run('show ' + other)
  assert.equal(stale.change.status, 'stale')
  assert.match(stale.change.note, /已过期/)
})

test('A3: proposal and entry IDs share one prefix space; members never see proposals', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const pid = await h.propose(id, { body: '新正文' })
  // Give the proposal an ID that shares the entry's first seven digits.
  const clash = id.slice(0, 7) + (id[7] === '0' ? '1' : '0') + pid.slice(8)
  const file = join(h.root, (await h.store()).id, 'brain.json')
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll(pid, clash))
  const fresh = new BrainCommands(new BrainProjects(h.root, { secrets: () => [], changes: true }), { secrets: () => [] }, async () => h.tasks)
  const run = (text, role = 'direct') => fresh.run(() => ({ sessionId: 's', role, cwd: h.cwd }), '/brain ' + text)
  await assert.rejects(run('show ' + id.slice(0, 7)), /brain_ambiguous_id/)
  await assert.rejects(run('approve ' + id.slice(0, 7)), /brain_ambiguous_id/)
  assert.equal((await run('show ' + clash.slice(0, 8))).change.id, clash)
  assert.equal((await run('show ' + id.slice(0, 8))).card.id, id)
  await assert.rejects(run('show ' + clash, 'member'), /brain_missing/)
  await assert.rejects(run('approve ' + clash, 'member'), /brain_member_read_only/)
})

test('A3: a target whose evidence no longer holds cannot take a change', async t => {
  const h = changeFixture(t)
  const head = h.git('rev-parse', 'HEAD')
  await h.confirmed('propose 占位 | 先登记项目')
  const store = await h.store()
  const id = store.propose({ kind: 'pointer', title: 'auto 标志', body: '在 a.ts', scope: {}, tags: [], sourceType: 'agent', sourceId: 'x',
    evidenceRefs: [{ commit: head, path: 'a.ts', symbol: 'auto' }] }, 'agent')
  await h.run('approve ' + id)
  const pid = await h.propose(id, { body: '仍在 a.ts' })
  assert.deepEqual((await h.run('show ' + pid)).actions.map(a => a.label), ['采纳', '驳回', '查看原条目'])
  writeFileSync(join(h.cwd, 'a.ts'), 'const other = true\n')
  h.git('commit', '-qam', 'drop auto')
  assert.deepEqual((await h.run('show ' + pid)).actions.map(a => a.label), ['驳回', '查看原条目'])
  await assert.rejects(h.run('approve ' + pid), /brain_change_evidence/)
  assert.equal((await h.store()).history(id).length, 2)
})

test('A3: approval re-checks task evidence after the binding check and before writing', async t => {
  let reads = 0
  let canceled = false
  const h = changeFixture(t, async tasks => {
    reads++
    return canceled && reads > 1 ? tasks.map(task => ({ ...task, status: 'canceled' })) : tasks
  })
  const head = h.git('rev-parse', 'HEAD')
  await h.confirmed('propose 占位 | 先登记项目')
  const store = await h.store()
  const id = store.propose({ kind: 'pointer', title: 'auto 标志', body: '在 a.ts', scope: {}, tags: [], sourceType: 'agent', sourceId: 'x',
    evidenceRefs: [{ commit: head, path: 'a.ts', symbol: 'auto', task: 'ws/TASK-7' }] }, 'agent')
  await h.run('approve ' + id)
  const pid = await h.propose(id, { body: '仍在 a.ts' })
  canceled = true
  await assert.rejects(h.run('approve ' + pid), /brain_change_evidence/)
  assert.equal(reads, 2)
  assert.equal((await h.store()).history(id).length, 2)
  assert.equal((await h.store()).changes()[0].proposal.status, 'pending')
  canceled = false
  await h.run('approve ' + pid)
  assert.equal(reads, 4)
  assert.equal((await h.store()).history(id).length, 3)
})
test('A4: the panel overview lists waiting changes with their before and after and counts them as pending', async t => {
  const h = changeFixture(t)
  const id = await h.confirmed()
  const view = () => h.service.overview(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }))
  const quiet = await view()
  assert.equal(quiet.changes, undefined)
  assert.equal(quiet.counts.pending, 0)
  const pid = await h.propose(id, { body: '按项目和任务分目录' })
  const waiting = await view()
  assert.equal(waiting.counts.pending, 1)
  assert.equal(waiting.changes.length, 1)
  const [row] = waiting.changes
  assert.deepEqual([row.change.id, row.change.status, row.change.revision, row.change.target.id], [pid, 'pending', 2, id])
  assert.deepEqual([row.change.before.body, row.change.after.body], ['按项目分目录', '按项目和任务分目录'])
  assert.equal(row.change.source, '模型提议 · 对话模型')
  assert.deepEqual(row.actions.map(a => a.command), ['/brain approve ' + pid + '@r2', '/brain reject ' + pid + '@r2', '/brain show ' + id])
  // Entry short IDs stay unique against proposal IDs.
  const entry = waiting.items.find(item => item.card.id === id)
  assert.ok(!pid.startsWith(entry.card.short))
  await h.run('approve ' + pid)
  const settled = await view()
  assert.equal(settled.changes, undefined)
  assert.equal(settled.counts.pending, 0)
  assert.equal(settled.items.find(item => item.card.id === id).card.revision, 3)
})

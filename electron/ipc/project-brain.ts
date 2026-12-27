import { ipcMain, shell } from 'electron'
import { z } from 'zod'
import { brainContext, type BrainHostDeps } from '../project-brain-host.js'
import { MemoryCredentialRejected, USER_MEMORY_KEY, type AutoMemory } from '../project-brain/auto-memory.js'
import { isProtectedMemoryFact, memoryLineKind } from '../project-brain/memory-line-kinds.js'
import { MEMORY_INDEX_LINE_CAP, memoryFactRef } from '../project-brain/memory-lines.js'
import type { MemoryProjects } from '../project-brain/memory-projects.js'
import { MEMORY_NO_FACT } from '../project-brain/memory-quick-add.js'
import { MemoryUndoRefused } from '../project-brain/memory-record.js'
import { memoryReadPath } from '../project-brain/memory-topics.js'
import type { MemorySalvage } from '../project-brain/memory-salvage-store.js'
import type { TidyUpRunner } from '../project-brain/tidy-up-runner.js'
import type { IpcContext } from './context.js'
import { handleSecure, mainWindowSenderPolicy } from './validators.js'

const id = z.string().min(1).max(256)
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workspace'), id: z.string().min(1).max(1024) }),
  z.strictObject({ kind: z.literal('session'), id }),
  z.strictObject({ kind: z.literal('agent'), id, workstreamId: id }),
  z.strictObject({ kind: z.literal('member'), id, swarmId: id }),
])
// Board candidates name a Swarm by its own repository; only reads and quick adds accept it.
const repoTarget = z.discriminatedUnion('kind', [...target.options, z.strictObject({ kind: z.literal('swarm'), id })])
const scope = z.enum(['project', 'user']).default('project')
const fact = z.strictObject({ line: z.int().nonnegative(), date: z.string().nullable(), text: z.string().max(4000) })
const schemas = {
  overview: z.strictObject({ target: repoTarget.nullable() }),
  history: z.strictObject({ target: target.nullable(), scope }),
  quickAdd: z.strictObject({ target: repoTarget.nullable(), scope, fact: z.string().min(1).max(2000), dated: z.boolean().default(true) }),
  edit: z.strictObject({ target: target.nullable(), scope, fact, text: z.string().max(2000) }),
  forget: z.strictObject({ target: target.nullable(), scope, fact }),
  undo: z.strictObject({ target: target.nullable(), scope, rowId: z.string().min(1).max(64) }),
  open: z.strictObject({ target: target.nullable(), scope, topic: z.string().max(40).optional() }),
  tidyNow: z.strictObject({ target }),
  command: z.strictObject({ target, text: z.string().min(1).max(12000) }),
  salvageAnswer: z.strictObject({ target, id, text: z.string().min(1).max(2000) }),
}

const ERRORS: Record<string, string> = {
  memory_credential_rejected: '内容疑似包含凭据，没有保存。请移除敏感信息。',
  [MEMORY_NO_FACT]: '请写下要记住的内容。',
  memory_fact_gone: '这一行已经变了，请刷新后再试。',
  memory_undo_refused: '这次修改含有已隐藏的敏感值，不能撤回。',
  memory_kept_changing: '记忆文件一直在变化，请稍后重试。',
  memory_unreadable: '无法读取记忆文件。',
  memory_no_repo: '当前目录无法访问，项目记忆不可用；跨项目偏好仍可使用。',
  memory_disabled: '自动记忆已在设置中关闭。',
  memory_salvage_unreadable: '没看懂这个回复：请回复 all、none，或要放回的编号（如 1 3 5）。',
  memory_salvage_gone: '这份提议已经过期或已回复，请刷新后再看。',
}
const message = (error: unknown) => {
  const code = error instanceof MemoryCredentialRejected ? 'memory_credential_rejected'
    : error instanceof MemoryUndoRefused ? 'memory_undo_refused' : error instanceof Error ? error.message : ''
  return ERRORS[code] ?? '记忆操作没有完成，请重试。'
}

const COMMAND_HELP = '用法：/memory 记住 <内容>、/memory 规则 <内容>、/memory 忘记 <原文>、/memory 整理、/memory（打开记忆面板）。加 me 表示跨项目偏好，例如 /memory me 记住 回复用中文。'

export interface MemoryIpcDeps extends BrainHostDeps {
  memory: AutoMemory
  projects: MemoryProjects
  tidyUp: TidyUpRunner
  salvage?: Pick<MemorySalvage, 'view' | 'answer'>
  enabled: () => boolean
  changed: (key?: string) => void
}

export function registerBrainIpc(ctx: IpcContext, deps: MemoryIpcDeps) {
  const { cwdOf } = brainContext(deps, ctx.workstreamService)
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null)
  handleSecure('workspace:register-roots', {
    authorize, schema: z.object({ roots: z.array(z.string().min(1).max(1024)).max(500) }).strict(),
    handler: async ({ roots }) => { await deps.projects.registerRoots(roots); return { ok: true } },
  })

  async function projectKey(t: z.infer<typeof repoTarget> | null) {
    if (!t) return null
    if (t.kind === 'workspace') return deps.projects.bindRegisteredRoot(t.id)
    return deps.projects.bind(cwdOf(t))
  }
  async function keyOf(t: z.infer<typeof repoTarget> | null, s: 'project' | 'user') {
    if (s === 'user') return USER_MEMORY_KEY
    const key = await projectKey(t)
    if (!key) throw new Error('memory_no_repo')
    return key
  }

  async function fileView(key: string) {
    const read = await deps.memory.read(key)
    deps.memory.noteOutside(key, read.text)
    return {
      key, path: deps.memory.paths(key).file, lines: read.lines, cap: MEMORY_INDEX_LINE_CAP, omitted: read.omitted,
      facts: read.facts.map(f => ({ ...f, kind: memoryLineKind(f.text).kind, protected: isProtectedMemoryFact(f), ref: memoryFactRef(f.text).ref })),
      topics: key === USER_MEMORY_KEY ? [] : (await deps.memory.topics(key)).map(({ topic, lines }) => ({ topic, lines })),
    }
  }

  const handle = <S extends z.ZodType>(channel: string, schema: S, run: (input: z.infer<S>) => Promise<unknown>) =>
    handleSecure(channel, {
      authorize, schema, stateWrite: true, // Even overview can register a repository.
      handler: async (input: z.infer<S>) => {
        try { return { ok: true, ...(await run(input) as object) } }
        catch (error) { return { ok: false, error: message(error) } }
      },
    })

  handle('memory:overview', schemas.overview, async ({ target: t }) => {
    let key: string | null = null
    try { key = await projectKey(t) } catch { key = null }
    return {
      overview: {
        enabled: deps.enabled(),
        project: key ? await fileView(key) : null,
        user: await fileView(USER_MEMORY_KEY),
        tidyUp: key ? await deps.tidyUp.view(key) : null,
        salvage: key && deps.salvage ? await deps.salvage.view(key) : null,
      },
    }
  })
  handle('memory:history', schemas.history, async ({ target: t, scope: s }) => {
    const key = await keyOf(t, s)
    const rows = await deps.memory.history(key)
    const names = new Map(deps.sessions.list().map(info => [info.id, info.title ?? null]))
    for (const ws of ctx.workstreamService?.store.listWorkstreams() ?? []) {
      for (const agent of ctx.workstreamService!.store.listAgents(ws.id)) {
        if (!names.has(agent.id)) {
          names.set(agent.id, `@${agent.handle}${agent.taskId ? ` (${agent.taskId})` : ''}`)
        }
      }
    }
    return { rows: rows.map(row => ({ ...row, chat: 'sessionId' in row.by ? names.get(row.by.sessionId) ?? null : null })) }
  })
  handle('memory:quick-add', schemas.quickAdd, async ({ target: t, scope: s, fact: text, dated }) => {
    const key = await keyOf(t, s)
    const { stated } = await deps.memory.quickAdd(key, text, { dated })
    deps.changed(key)
    return { stated }
  })
  handle('memory:edit', schemas.edit, async ({ target: t, scope: s, fact: f, text }) => {
    const key = await keyOf(t, s)
    await deps.memory.edit(key, f, text)
    deps.changed(key)
    return {}
  })
  handle('memory:forget', schemas.forget, async ({ target: t, scope: s, fact: f }) => {
    const key = await keyOf(t, s)
    await deps.memory.edit(key, f, '')
    deps.changed(key)
    return {}
  })
  handle('memory:undo', schemas.undo, async ({ target: t, scope: s, rowId }) => {
    const key = await keyOf(t, s)
    const undone = await deps.memory.undo(key, rowId)
    deps.changed(key)
    return { undone }
  })
  handle('memory:open', schemas.open, async ({ target: t, scope: s, topic }) => {
    const key = await keyOf(t, s)
    await deps.memory.ensure(key)
    const path = topic ? memoryReadPath(deps.memory.paths(key).folder, topic) : deps.memory.paths(key).file
    if (!path) throw new Error('memory_topic_invalid')
    const failure = await shell.openPath(path)
    if (failure) throw new Error(failure)
    return { path }
  })
  handle('memory:tidy-now', schemas.tidyNow, async ({ target: t }) => {
    const key = await keyOf(t, 'project')
    return deps.tidyUp.tidyNow(key)
  })
  handle('memory:salvage-answer', schemas.salvageAnswer, async ({ target: t, id: proposalId, text }) => {
    if (!deps.salvage) throw new Error('memory_salvage_gone')
    if (!deps.enabled()) throw new Error('memory_disabled')
    const key = await keyOf(t, 'project')
    const answered = await deps.salvage.answer(key, proposalId, text)
    if ('unreadable' in answered) throw new Error('memory_salvage_unreadable')
    if ('gone' in answered) throw new Error('memory_salvage_gone')
    deps.changed(key)
    return { answered }
  })
  handle('memory:command', schemas.command, async ({ target: t, text }) => {
    const body = text.trim().replace(/^\/(?:memory|brain)\b\s*/iu, '')
    const user = /^(?:me|全局)\b\s*/iu.exec(body)
    const rest = user ? body.slice(user[0].length) : body
    const s = user ? 'user' as const : 'project' as const
    const verb = /^(记住|记一条|remember|add|规则|rule|忘记|forget|整理|tidy|help|帮助)[:：\s]*/iu.exec(rest)
    const arg = verb ? rest.slice(verb[0].length).trim() : rest.trim()
    if (!deps.enabled()) throw new Error('memory_disabled')
    if (!verb) {
      if (!arg) return { text: '已打开记忆面板。', openPanel: true }
      const key = await keyOf(t, s)
      const { stated } = await deps.memory.quickAdd(key, arg)
      deps.changed(key)
      return { text: stated ? '这条已经在记忆里了。' : `已记住：${arg}` }
    }
    const name = verb[1]!.toLowerCase()
    if (name === 'help' || name === '帮助') return { text: COMMAND_HELP }
    if (name === '整理' || name === 'tidy') {
      const started = await deps.tidyUp.tidyNow(await keyOf(t, 'project'))
      return { text: 'started' in started ? '已开始整理记忆，完成后会在记忆面板显示结果。'
        : started.refused === 'busy' ? '这个项目有会话正在运行，等它结束后再整理。' : '整理正在进行中。' }
    }
    if (!arg) return { text: COMMAND_HELP }
    const key = await keyOf(t, s)
    if (name === '忘记' || name === 'forget') {
      const made = await deps.memory.forget(key, arg, { kind: 'person' })
      deps.changed(key)
      return { text: made.removed.length ? `已忘记：${arg}` : '没有找到这一行；请写出 MEMORY.md 里的原文，或在记忆面板里点「忘记」。' }
    }
    const rule = name === '规则' || name === 'rule'
    const { stated } = await deps.memory.quickAdd(key, rule && !/^(rule|规则)\s*[:：]/iu.test(arg) ? `Rule: ${arg}` : arg, { dated: !rule })
    deps.changed(key)
    return { text: stated ? '这条已经在记忆里了。' : rule ? `已记为规则（只有你能修改）：${arg}` : `已记住：${arg}` }
  })

  return () => {
    for (const channel of ['memory:overview', 'memory:history', 'memory:quick-add', 'memory:edit', 'memory:forget', 'memory:undo',
      'memory:open', 'memory:tidy-now', 'memory:command', 'memory:salvage-answer']) ipcMain.removeHandler(channel)
  }
}

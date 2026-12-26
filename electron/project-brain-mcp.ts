import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ControlPlaneMount } from './agent-runtime/control-plane.js'
import type { TokenScope } from './agent-runtime/token-table.js'
import type { BrainPromptLoader } from './agent-runtime/brain-prompt.js'
import type { SwarmCaller } from './swarm/swarm-types.js'
import type { WorkstreamCaller } from './workstream/workstream-permissions.js'
import type { WorkstreamService } from './workstream/workstream-service.js'
import { brainContext, type BrainHostDeps, type MemorySession } from './project-brain-host.js'
import { MemoryCredentialRejected, MemoryProtected, USER_MEMORY_KEY, type AutoMemory } from './project-brain/auto-memory.js'
import type { MemoryChange } from './project-brain/memory-lines.js'
import type { MemoryProjects } from './project-brain/memory-projects.js'
import { looksSecret } from './project-brain/memory-secrets.js'
import { MEMORY_READ_NAME } from './project-brain/memory-topics.js'
import type { MemorySessionSync } from './project-brain/memory-session-sync.js'

export const MEMORY_REMEMBER = 'MemoryRemember'
export const MEMORY_FORGET = 'MemoryForget'
export const MEMORY_READ = 'MemoryRead'
export const MEMORY_WRITE_TOOLS = [MEMORY_REMEMBER, MEMORY_FORGET] as const
/** A plain conversation's own token on the `brain` plane: memory only, no coordination tools. */
export type BrainSessionCaller = { brainSessionId: string }
type Caller = WorkstreamCaller | SwarmCaller | BrainSessionCaller

const scope = { type: 'string', enum: ['project', 'user'], default: 'project' }
const readScope = { type: 'string', enum: ['project', 'user', 'all'], default: 'project' }
const definitions = {
  [MEMORY_REMEMBER]: {
    name: MEMORY_REMEMBER,
    description: 'Save one lasting line to AhaStudio memory now (no approval needed): a decision and why, a rule/preference the person stated, or a costly gotcha. ' +
      "One fact in the person's language starting Rule:/Prefers:/Decided:/Lesson:/Fact:. Use ref for path#symbol, topic for memory/<topic>.md details, replaces to atomically update an outdated non-protected line, scope=user for cross-project prefs. Never progress, guesses or secrets.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['fact'], properties: {
      fact: { type: 'string', minLength: 1, maxLength: 500 },
      topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
      ref: { type: 'string', minLength: 1, maxLength: 200 },
      replaces: { type: 'string', minLength: 1, maxLength: 600 },
      scope } },
  },
  [MEMORY_FORGET]: {
    name: MEMORY_FORGET,
    description: 'Remove one outdated or wrong line from MEMORY.md by its exact text. Undated lines and the person\'s Rule/Prefers/Decided lines are protected (returns the existing line so you can mention the conflict to the person).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['fact'], properties: { fact: { type: 'string', minLength: 1, maxLength: 600 }, scope } },
  },
  [MEMORY_READ]: {
    name: MEMORY_READ,
    description: 'List memory/ topics and journal/YYYY-MM with titles, read one by topic name (e.g. release or journal/2026-12), or search MEMORY.md, memory/, and USER_MEMORY.md (scope="all") by query or file path.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      topic: { type: 'string', pattern: MEMORY_READ_NAME.source }, query: { type: 'string', minLength: 1, maxLength: 300 }, scope: readScope } },
  },
}
const rememberArgs = z.strictObject({
  fact: z.string().trim().min(1).max(500),
  topic: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  ref: z.string().trim().min(1).max(200).optional(),
  replaces: z.string().trim().min(1).max(600).optional(),
  scope: z.enum(['project', 'user']).default('project'),
})
const forgetArgs = z.strictObject({ fact: z.string().trim().min(1).max(600), scope: z.enum(['project', 'user']).default('project') })
const readArgs = z.strictObject({
  topic: z.string().regex(MEMORY_READ_NAME).optional(),
  query: z.string().trim().min(1).max(300).optional(),
  scope: z.enum(['project', 'user', 'all']).default('project'),
})

export interface MemoryUpdateNote { added: string[]; removed: string[]; topics: string[] }

export interface MemoryMcpDeps extends BrainHostDeps {
  memory: AutoMemory
  projects: MemoryProjects
  sync: MemorySessionSync
  enabled: () => boolean
  /** The person's own words in the conversation's current turn, for the re-add guard; undefined when none. */
  ownerWords: (sessionId: string) => string | undefined
  /** A conversation's memory changed in its turn: its collapsed receipt. */
  noted: (sessionId: string, note: MemoryUpdateNote) => void
  /** A Workstream sub-agent's memory changed in its turn: timeline receipt & visibility. */
  subAgentNoted?: (session: MemorySession, note: MemoryUpdateNote) => void
  changed: (key: string) => void
}

// Only the desktop mounts this extension. A standalone kernel has no memory.
export function createBrainMcp(deps: MemoryMcpDeps, ws?: WorkstreamService) {
  const context = brainContext(deps, ws)

  function resolve(caller: Caller): MemorySession {
    const deny = (): never => { throw new Error('memory_session_unavailable') }
    if ('brainSessionId' in caller) {
      const session = context.resolve({ kind: 'session', id: caller.brainSessionId })
      return session.role === 'direct' ? session : deny()
    }
    if ('workstreamId' in caller) {
      if (!ws || !caller.agentId || caller.role === 'user') return deny()
      const agent = ws.store.getAgent(caller.workstreamId, caller.agentId)
      if (!agent || agent.archived || agent.role !== caller.role || agent.taskId !== caller.taskId) return deny()
      if (caller.role === 'orchestrator') {
        if (!caller.sessionId || caller.agentId !== caller.orchestratorAgentId) return deny()
        const session = context.resolve({ kind: 'session', id: caller.sessionId })
        if (session.workstreamId !== caller.workstreamId || session.role !== 'orchestrator') return deny()
        return session
      }
      return context.resolve({ kind: 'agent', id: caller.agentId, workstreamId: caller.workstreamId })
    }
    if (caller.role === 'member' && caller.memberId) return context.resolve({ kind: 'member', id: caller.memberId, swarmId: caller.swarmId })
    if ((caller.role === 'coordinator' || caller.role === 'lobby') && caller.sessionId) {
      const session = context.resolve({ kind: 'session', id: caller.sessionId })
      if (session.role === 'direct') return session
    }
    return deny()
  }

  // Conversations the person drives and Workstream task agents write. Swarm members only read: their
  // prompts come from other agents, not from the person.
  function writes(caller: Caller, session: MemorySession) {
    if ('workstreamId' in caller) return caller.role === 'orchestrator' || caller.role === 'task-agent'
    return session.role === 'direct'
  }

  async function keyFor(session: MemorySession, scopeName: 'project' | 'user') {
    return scopeName === 'user' ? USER_MEMORY_KEY : await deps.projects.bind(session.cwd)
  }

  const noRepo = { status: 'unavailable', notice: '当前目录不属于 Git 仓库，项目记忆不可用；跨项目偏好可用 scope "user"。' }

  function receipt(session: MemorySession, key: string, change: MemoryChange, topic?: string) {
    deps.sync.selfChanged(session.sessionId, key, change)
    deps.changed(key)
    const shown = ({ line }: { line: string }) => looksSecret(line, deps.secrets()) ? '内容已隐藏' : line
    const note = { added: change.added.map(shown), removed: change.removed.map(shown), topics: topic ? [`memory/${topic}.md`] : [] }
    if (!note.added.length && !note.removed.length && !note.topics.length) return
    if (session.role === 'member') deps.subAgentNoted?.(session, note)
    else deps.noted(session.sessionId, note)
  }

  async function dispatchTool(caller: Caller, tool: string, args: unknown) {
    if (!deps.enabled()) return { status: 'unavailable', notice: '自动记忆已关闭。' }
    const session = resolve(caller)
    if (tool === MEMORY_READ) {
      const input = readArgs.parse(args ?? {})
      if (input.scope === 'all') {
        const projectKey = await deps.projects.bind(session.cwd)
        if (input.topic) {
          if (!projectKey) return noRepo
          return { topic: input.topic, text: await deps.memory.readTopic(projectKey, input.topic) ?? null }
        }
        if (input.query) {
          const [projHits, userHits] = await Promise.all([
            projectKey ? deps.memory.search(projectKey, input.query) : Promise.resolve([]),
            deps.memory.search(USER_MEMORY_KEY, input.query),
          ])
          const hits = [...projHits, ...userHits].sort((a, b) => b.score - a.score).slice(0, 20)
          return { hits }
        }
        const [proj, user] = await Promise.all([
          projectKey ? deps.memory.read(projectKey) : Promise.resolve(null),
          deps.memory.read(USER_MEMORY_KEY),
        ])
        const topics = projectKey ? (await deps.memory.topics(projectKey)).map(({ topic, lines, title }) => ({ file: `memory/${topic}.md`, ...(title ? { title } : {}), lines })) : []
        return {
          ...(proj ? { lines: proj.lines, omitted: proj.omitted, factsCount: proj.facts.length } : { projectUnavailable: true }),
          userLines: user.lines, userFactsCount: user.facts.length, topics,
        }
      }
      const key = await keyFor(session, input.scope)
      if (!key) return noRepo
      if (input.topic) return { topic: input.topic, text: await deps.memory.readTopic(key, input.topic) ?? null }
      if (input.query) return { hits: await deps.memory.search(key, input.query) }
      const { lines, omitted, facts } = await deps.memory.read(key)
      const topics = input.scope === 'project'
        ? (await deps.memory.topics(key)).map(({ topic, lines, title }) => ({ file: `memory/${topic}.md`, ...(title ? { title } : {}), lines }))
        : []
      return { lines, omitted, factsCount: facts.length, topics }
    }
    if (!writes(caller, session)) return { status: 'unavailable', notice: '当前角色只能读取记忆。' }
    try {
      if (tool === MEMORY_REMEMBER) {
        const input = rememberArgs.parse(args ?? {})
        if (input.scope === 'user' && input.topic) return { status: 'invalid', notice: '跨项目偏好只有 USER_MEMORY.md 一个文件，不能指定 topic。' }
        if (input.topic && input.replaces) return { status: 'invalid', notice: 'replaces 只用于替换 MEMORY.md 里的单行，不能和 topic 同时使用。' }
        const key = await keyFor(session, input.scope)
        if (!key) return noRepo
        const isTaskAgent = 'workstreamId' in caller && caller.role === 'task-agent'
        const words = isTaskAgent ? '' : deps.ownerWords(session.sessionId) ?? ''
        const made = await deps.memory.remember(key, session.sessionId, input.fact, input.topic, words, {
          ...(input.ref ? { ref: input.ref } : {}),
          ...(input.replaces ? { replaces: input.replaces } : {}),
          ...(isTaskAgent && session.label ? { source: session.label } : {}),
        })
        if ('keptOut' in made && made.keptOut) return { status: 'kept_out', notice: '整理在两周内移出过这条，已放进 memory/archive.md；本人要求时才放回。' }
        receipt(session, key, made.change, input.topic)
        if ('replaced' in made && made.replaced) return { status: 'replaced' }
        return { status: made.stated ? 'already_saved' : 'saved' }
      }
      if (tool === MEMORY_FORGET) {
        const input = forgetArgs.parse(args ?? {})
        const key = await keyFor(session, input.scope)
        if (!key) return noRepo
        const made = await deps.memory.forget(key, input.fact, { kind: 'agent', sessionId: session.sessionId })
        if (made.removed.length > 0) receipt(session, key, made)
        return { status: made.removed.length > 0 ? 'forgotten' : 'not_found' }
      }
    } catch (error) {
      if (error instanceof MemoryProtected) {
        return {
          status: 'protected',
          ...(error.existingLines.length > 0 ? { existing: error.existingLines } : {}),
          notice: '这是本人写的规则、偏好、决策或无日期行，只有本人能改。请在回复里说明与现状的冲突，方便本人直接修改。',
        }
      }
      if (error instanceof MemoryCredentialRejected) return { status: 'refused', notice: '内容疑似包含凭据，没有保存。' }
      if (error instanceof z.ZodError) return { status: 'invalid', notice: '参数不符合要求。' }
      throw error
    }
    throw new Error('memory_tool_unknown')
  }

  function extend<C extends Caller>(base: ControlPlaneMount<C>) {
    type Bound = { caller: C; current: () => C }
    const names = Object.keys(definitions)
    const mount: ControlPlaneMount<Bound> = {
      ...base,
      toolPattern: new RegExp('^(?:' + names.join('|') + ')$|' + base.toolPattern.source),
      authenticate(token) {
        const caller = base.authenticate(token)
        if (!caller) return null
        return { caller, current: () => {
          const live = base.authenticate(token)
          if (!live || !isDeepStrictEqual(live, caller)) throw new Error('memory_context_changed')
          return live
        } }
      },
      receiptScope: base.receiptScope ? (bound => base.receiptScope!(bound.caller)) : undefined,
      isReadCall: (tool, args) => tool === MEMORY_READ || (!(tool in definitions) && (base.isReadCall?.(tool, args) ?? false)),
      // Memory writes go to app-state.db and files: their receipt claim commits before they run.
      durableClaim: (tool, args) => tool in definitions || (base.durableClaim?.(tool, args) ?? true),
      async dispatch({ caller, current }, tool, args, signal, ctx) {
        if (tool in definitions) {
          try { return await dispatchTool(current(), tool, args) }
          catch { return { status: 'unavailable', notice: '当前会话不能使用项目记忆。' } }
        }
        const result = await base.dispatch(caller, tool, args, signal, ctx)
        if (tool !== '_context' || !deps.enabled()) return result
        let session: MemorySession
        try { session = resolve(current()) } catch { return result }
        const catalog = result as { tools: string[]; toolDefs: unknown[] }
        const shown = writes(current(), session) ? [MEMORY_REMEMBER, MEMORY_FORGET, MEMORY_READ] : [MEMORY_READ]
        return { ...catalog, tools: [...catalog.tools, ...shown], toolDefs: [...catalog.toolDefs, ...shown.map(name => definitions[name as keyof typeof definitions])] }
      },
    }
    return mount
  }

  /** The `brain` plane: one token per plain conversation, serving the memory tools and what `withMore` adds. */
  function sessionPlane(
    tokens: TokenScope<BrainSessionCaller>, endpointUrl: () => string,
    withMore: (mount: ControlPlaneMount<BrainSessionCaller>) => ControlPlaneMount<BrainSessionCaller> = (mount) => mount,
  ) {
    const issued = new Map<string, string>()
    const mount = extend<BrainSessionCaller>(withMore({
      prefix: 'brain',
      toolPattern: /^_context$/,
      authenticate: token => tokens.lookup(token),
      receiptScope: caller => `brain:${caller.brainSessionId}`,
      async dispatch(_caller, tool) {
        if (tool !== '_context') throw new Error('memory_tool_unknown')
        return { tools: [], toolDefs: [], errorFormat: 'json' }
      },
      failure: () => ({ status: 404, body: { ok: false, code: 'not_found', error: 'Unknown tool' } }),
    }))
    return {
      mount,
      credentials(sessionId: string) {
        let token = issued.get(sessionId)
        if (!token) { token = tokens.issue({ brainSessionId: sessionId }); issued.set(sessionId, token) }
        return { url: endpointUrl(), token }
      },
    }
  }

  const prompt: BrainPromptLoader = async ({ target, text, budget, hasQuery, canWrite, delivery, signal }) =>
    deps.sync.prompt({ target, text, budget, hasQuery, ...(canWrite !== undefined ? { canWrite } : {}), signal, ...(delivery ? { delivery: delivery as never } : {}) })
  prompt.correction = (id, options) => deps.sync.correction(id, options)
  prompt.recall = (id, text, options) => deps.sync.recall(id, text, options)
  prompt.reset = id => deps.sync.reset(id)
  prompt.prepare = target => deps.sync.prepare(target)
  return { extend, sessionPlane, prompt }
}

/** Pre-approves the memory tools for a launcher; the write tools only for launchers whose callers may write. */
export function withBrainApproval<S extends { approvedTools: string[] }, T>(launch: (spec: S) => T, { propose = false } = {}) {
  return (spec: S) => launch({ ...spec, approvedTools: [...spec.approvedTools, MEMORY_READ, ...(propose ? MEMORY_WRITE_TOOLS : [])] })
}

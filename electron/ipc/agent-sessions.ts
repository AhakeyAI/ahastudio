import { randomUUID } from 'node:crypto';
import { MarkupDeliveries, reconcileMarkup, webImages, isWebImage } from '../browser/markup.js';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { AGENT_DRIVER_IDS, type AgentDriverCapabilities, type AgentDriverId } from '../agent-drivers/driver-capabilities.js';
import { collectAttachments, type AttachmentClaimPort } from '../agent-runtime/attachment-gc.js';
import type { TimelineHistoryReader } from '../agent-runtime/timeline-journal.js';
import type { DriverRegistry } from '../agent-drivers/driver-registry.js';
import { WorkspaceFileSearch } from '../agent-drivers/workspace-file-search.js';
import { onGitRefresh } from './git.js';
import type { AgentTurnAttachment } from '../orchestration/agent-session-driver.js';
import { AGENT_SESSION_ID, type AgentSessionInfo, type AgentSessionManager } from '../orchestration/agent-session-manager.js';
import { AGENT_PERMISSION_CHOICES } from '../orchestration/agent-permissions.js';
import { acpSkillDirsSignature, findAcpSkill, scanAcpDiskSkills } from '../agent-drivers/acp/acp-skills.js';
import {
  listAntigravityPlugins,
  listAntigravityPluginSkills,
  setAntigravityPluginEnabled,
} from '../agent-drivers/acp/antigravity-plugins.js';
import { acpReplayTimeline, listAcpThreads, loadAcpThread } from '../agent-drivers/acp/acp-thread-history.js';
import {
  listClaudePlugins,
  listClaudePluginSkills,
  setClaudePluginEnabled,
} from '../agent-drivers/claude/claude-plugins.js';
import { claudeSkillDirsSignature, findClaudeSkill, scanClaudeDiskSkills } from '../agent-drivers/claude/claude-skills.js';
import { claudeThreadTimeline, listClaudeThreads, readClaudeThread } from '../agent-drivers/claude/claude-thread-history.js';
import type { CodexCatalog, CodexModelOption, CodexSkillOption } from '../orchestration/codex-catalog.js';
import type { CodexRuntimeReport } from '../orchestration/codex-runtime-diagnostics.js';
import { codexThreadTimeline } from '../orchestration/codex-thread-history.js';
import { WorkerTimelinePatchCoalescer } from '../orchestration/worker-timeline.js';
import type { IpcContext } from './context.js';
import { assertForwardableMessage, handleSecure, mainWindowSenderPolicy } from './validators.js';
import { getSettingsWindow, settingsWindowSenderId } from './settings-window.js';

const id = z.string().regex(AGENT_SESSION_ID);
const policy = z.enum(['read-only', 'workspace-write', 'full-auto']);
const permission = z.object({
  permissionMode: z.enum(AGENT_PERMISSION_CHOICES), readOnly: z.boolean(),
}).strict();
const optionalName = z.string().trim().min(1).max(200).nullish();
const absolutePath = z.string().min(1).max(2048).refine((value) => isAbsolute(value), 'Path must be absolute');

const IMAGE_EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' } as const;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 20;

const attachmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('skill'), name: z.string().trim().min(1).max(200), path: z.string().trim().min(1).max(2048) }).strict(),
  z.object({ type: z.literal('localImage'), path: absolutePath, name: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ type: z.literal('file'), path: absolutePath, name: z.string().trim().min(1).max(200).optional() }).strict(),
]);

/** A file name safe on every platform, keeping the extension the agent will look at. */
const safeFileName = (name: string) =>
  basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/^\.+/u, '_').slice(0, 120) || 'file';

const createSchema = z.object({
  cwd: z.string().min(1).max(1024).optional(),
  provider: z.enum(AGENT_DRIVER_IDS).optional(),
  policy: policy.optional(),
  permission: permission.optional(),
  model: optionalName,
  effort: optionalName,
  network: z.boolean().optional(),
}).strict().refine((input) => input.policy || input.permission, 'policy or permission is required');
const messageFields = z.object({
  hostComposed: z.literal(true).optional(),
  id, text: z.string().max(512_000), policy: policy.optional(), permission: permission.optional(), model: optionalName, effort: optionalName,
  network: z.boolean().optional(), freshContext: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS).optional(),
}).strict();
const sendSchema = messageFields.refine(input => input.text.trim() || input.attachments?.length, 'Message is empty');
const enqueueSchema = messageFields.extend({ webImages: webImages.optional() }).refine(input =>
  (input.text.trim() || input.attachments?.length || input.webImages?.length) &&
  (input.attachments?.length ?? 0) + (input.webImages?.length ?? 0) <= MAX_ATTACHMENTS);
const goalActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('show') }).strict(),
  z.object({ type: z.literal('clear') }).strict(),
  z.object({ type: z.literal('pause') }).strict(),
  z.object({ type: z.literal('resume') }).strict(),
  z.object({ type: z.literal('set'), objective: z.string().max(8_000) }).strict(),
]);
const goalSchema = z.object({ id, action: goalActionSchema }).strict();
const feedbackSchema = z.object({ id, reason: z.string().max(4_000).optional() }).strict();
const unqueueSchema = z.object({
  id, messageId: z.string().min(1).max(64), discard: z.boolean().optional(),
  webBudget: z.number().int().min(0).max(32 * 1024 * 1024).optional(),
}).strict();
const catalogSchema = z.object({ id, reload: z.boolean().optional() }).strict();
const modelsSchema = z.object({ id: id.optional() }).strict();
const searchSchema = z.object({ id, query: z.string().max(200) }).strict();
const skillSwitchSchema = z.object({ id, path: absolutePath, enabled: z.boolean() }).strict();
const pluginSwitchSchema = z.object({
  id,
  pluginId: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/u),
  enabled: z.boolean(),
}).strict();
const imageSchema = z.object({
  id,
  name: z.string().trim().min(1).max(200),
  mime: z.enum(Object.keys(IMAGE_EXTENSIONS) as [keyof typeof IMAGE_EXTENSIONS, ...(keyof typeof IMAGE_EXTENSIONS)[]]),
  // Base64 grows by 4/3; the decoded size is checked again below.
  data: z.string().min(1).max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4),
}).strict();
const fileSchema = z.object({
  id,
  name: z.string().trim().min(1).max(200),
  data: z.string().min(1).max(Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4),
}).strict();
const answerSchema = z.object({
  id, requestId: z.string().min(1).max(64),
  answers: z.record(z.string().max(200), z.array(z.string().max(4_000)).max(20)).nullable(),
}).strict();
const targetSchema = z.object({ id }).strict();
// Matches MAX_SESSION_TITLE in src/lib/session-title.ts; the renderer checks it in characters first.
const renameSchema = z.object({ id, title: z.string().max(400).refine((value) => [...value.trim()].length <= 80, '标题最多 80 个字') }).strict();
const threadId = z.string().min(1).max(200).regex(/^[\w-]+$/u);
const historySchema = z.object({
  cwd: absolutePath, provider: z.enum(AGENT_DRIVER_IDS).optional(), search: z.string().max(200).optional(), archived: z.boolean().optional(),
  cursor: z.string().min(1).max(2048).nullish(),
}).strict();
const openHistorySchema = z.object({
  threadId, policy, provider: z.enum(AGENT_DRIVER_IDS).optional(), cwd: absolutePath.optional(), title: z.string().max(400).optional(),
}).strict();
const archiveSchema = z.object({ threadId, archived: z.boolean() }).strict();
const setPermissionSchema = z.object({ id, permission }).strict();
const approveDenialSchema = z.object({ id, denialId: z.string().min(1).max(64) }).strict();
// Any durable timeline by its `workerHandle`: a conversation, a Workstream sub-agent or a Swarm member.
const timelineHandle = z.string().max(160).regex(/^(?:agent-session-[a-f0-9-]{36}|workstream:[\w-]{1,96}|swarm:[\w-]{1,128})$/u);
const pageSchema = z.object({
  id: timelineHandle, beforeTurn: z.string().min(1).max(512).nullish(), beforeItem: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullish(),
}).strict().refine((input) => input.beforeItem === undefined || input.beforeItem === null || input.beforeTurn, 'beforeItem needs beforeTurn');
const textSchema = z.object({
  id: timelineHandle, turnKey: z.string().min(1).max(512), itemId: z.string().max(512), field: z.string().regex(/^[A-Za-z]+(\.\d{1,5}\.[A-Za-z]+)?$/u).max(64),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), limit: z.number().int().min(1).max(256 * 1024).optional(),
}).strict();
const respondSchema = z.object({
  id, requestId: z.string().min(1).max(64), allow: z.boolean(), reason: z.string().max(2_000).optional(),
}).strict();

/** One CLI as the model settings show it; a null reason means the role may use it. */
export interface AgentHarness { id: AgentDriverId; coordinatorProblem: string | null; agentProblem: string | null; efforts: boolean; readOnly: boolean }

const fail = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

const isInside = (root: string, path: string) => {
  const rel = relative(root, path);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
};

/** Channels that change a session, start a provider process, or have an outside side effect. */
const WRITE_CHANNELS: ReadonlySet<string> = new Set([
  'create', 'send', 'enqueue', 'unqueue', 'resume-queue', 'steer', 'interrupt', 'respond', 'answer', 'close',
  'rename', 'handoff', 'reclaim', 'goal', 'reload-tools', 'upload-feedback', 'open-history',
  'set-permission', 'approve-auto-review-denial', 'set-plugin-enabled',
]);
/** Bounded local state mutations drained by `stopStateIpc()` on quit (never long-running CLI handshakes). */
const STATE_WRITE_CHANNELS: ReadonlySet<string> = new Set([
  'close', 'rename', 'unqueue', 'resume-queue', 'respond', 'answer', 'reclaim', 'set-permission', 'approve-auto-review-denial',
]);

export function registerAgentSessionsIpc(
  ctx: IpcContext,
  manager: AgentSessionManager,
  options: {
    ownsWidget?: (sessionId: string, id: string) => boolean;
    confirmClose?: (sessionId: string) => Promise<boolean>;
    /** Models, skills, plugins, and file search; without it the composer offers none of them. */
    catalog?: CodexCatalog;
    inspectRuntime?: (cwd: string, probe: boolean) => Promise<CodexRuntimeReport>;
    runtimeCwd?: () => string;
    revealRuntimeConfig?: () => void;
    /** Where pasted images are kept, one folder per session; without it images cannot be attached. */
    attachmentsDir?: () => string;
    /**
     * Durable attachment claims: files of closed sessions are then removed only after every claim was
     * released for a grace period. Without it they are removed at once.
     */
    attachmentClaims?: AttachmentClaimPort;
    skipAttachmentCleanup?: boolean;
    /** Durable history of every timeline, for older pages and full output; without it only conversations page. */
    history?: TimelineHistoryReader;
    /** Native drivers the person can start sessions with. */
    drivers?: Pick<DriverRegistry, 'list'> & Partial<Pick<DriverRegistry, 'has'>>;
    /** Single-driver availability check so `create` never scans all 6 CLIs. */
    isDriverInstalled?: (provider: AgentDriverId) => boolean;
    /** Opens the terminal pane that continues a handed-off conversation, and tells whether it still runs. */
    terminal?: {
      open: (input: { cliId: string; args: string[]; cwd: string; notice?: string | null }) => Promise<{ ptyId: string; cwd?: string }>;
      isAlive: (ptyId: string) => boolean;
    };
    /**
     * Throws when a write to this session (or, for `null`, a new session) is not allowed, e.g. its
     * Workstream snapshot is from a newer version and opens read-only (I10).
     */
    assertWritable?: (sessionId: string | null) => void;
    /** What the model settings can offer: which CLIs each role may use, and a CLI's models. */
    modelSettings?: {
      harnesses: () => AgentHarness[];
      models: (provider: AgentDriverId) => Promise<{ models: CodexModelOption[]; suggestions: string[]; efforts: string[] }>;
    };
    /** Optional overrides for disk/plugin skill loaders (used by tests). */
    skillLoaders?: {
      scanClaudeDiskSkills?: typeof scanClaudeDiskSkills;
      scanAcpDiskSkills?: typeof scanAcpDiskSkills;
      claudeSkillDirsSignature?: typeof claudeSkillDirsSignature;
      acpSkillDirsSignature?: typeof acpSkillDirsSignature;
      listClaudePluginSkills?: typeof listClaudePluginSkills;
      listAntigravityPluginSkills?: typeof listAntigravityPluginSkills;
    };
  } = {},
): { dispose: () => void; checkAttachments: (sessionId: string, attachments: readonly AgentTurnAttachment[]) => Promise<void> } {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const { catalog } = options;
  const fileSearch = new WorkspaceFileSearch();
  const offGitRefresh = onGitRefresh((rootPath) => fileSearch.invalidate(rootPath));
  const sessionInfo = (sessionId: string) => {
    const info = manager.sessionInfo(sessionId);
    if (!info) throw new Error('会话不存在');
    return info;
  };
  const sessionCwd = (sessionId: string) => sessionInfo(sessionId).cwd;
  // Each provider-specific channel refuses a session whose driver lacks it, so no control works by accident.
  const requireCapability = (sessionId: string, capability: keyof AgentDriverCapabilities, label: string) => {
    const info = sessionInfo(sessionId);
    if (!info.capabilities[capability]) throw new Error(`当前会话驱动不支持${label}`);
    return info;
  };
  const requireCatalog = () => {
    if (!catalog) throw new Error('当前环境无法读取 Codex 目录');
    return catalog;
  };
  const imagesDir = (sessionId: string) => {
    if (!options.attachmentsDir) throw new Error('当前环境不支持图片附件');
    return join(options.attachmentsDir(), sessionId);
  };
  const scanClaudeDisk = options.skillLoaders?.scanClaudeDiskSkills ?? scanClaudeDiskSkills;
  const scanAcpDisk = options.skillLoaders?.scanAcpDiskSkills ?? scanAcpDiskSkills;
  const claudeDirSig = options.skillLoaders?.claudeSkillDirsSignature ?? claudeSkillDirsSignature;
  const acpDirSig = options.skillLoaders?.acpSkillDirsSignature ?? acpSkillDirsSignature;
  const listClaudePluginsSkills = options.skillLoaders?.listClaudePluginSkills ?? listClaudePluginSkills;
  const listAntigravityPluginsSkills = options.skillLoaders?.listAntigravityPluginSkills ?? listAntigravityPluginSkills;
  const sessionSkillDirCache = new Map<string, {
    cwd: string;
    provider: AgentDriverId;
    dirSig: string;
    extraDiskSkills: CodexSkillOption[] | null;
  }>();
  const computeSkillDirSig = (provider: AgentDriverId, cwd: string): string | null => {
    if (provider === 'claude') return claudeDirSig(cwd);
    if (provider === 'antigravity' || provider === 'opencode') return acpDirSig(provider, cwd);
    return null;
  };
  const seedSkillDirBaseline = (info: Pick<AgentSessionInfo, 'id' | 'provider' | 'cwd' | 'capabilities' | 'status'>) => {
    if (!info.capabilities?.skills) return;
    if (info.status === 'starting' || info.status === 'suspended' || info.status === 'closed') {
      sessionSkillDirCache.delete(info.id);
      return;
    }
    const dirSig = computeSkillDirSig(info.provider, info.cwd);
    if (dirSig === null) return;
    if (typeof manager.skills === 'function' && manager.skills(info.id).length === 0) return;
    sessionSkillDirCache.set(info.id, { cwd: info.cwd, provider: info.provider, dirSig, extraDiskSkills: null });
  };
  if (typeof manager.list === 'function') {
    for (const session of manager.list()) seedSkillDirBaseline(session);
  }
  const mergeUniqueSkills = (base: readonly CodexSkillOption[], extra: readonly CodexSkillOption[]): CodexSkillOption[] => {
    if (extra.length === 0) return [...base];
    const seen = new Set(base.map((item) => item.name.toLowerCase()));
    return [...base, ...extra.filter((item) => !seen.has(item.name.toLowerCase()))];
  };
  const resolveSessionBaseSkills = (
    sessionId: string,
    provider: 'claude' | 'antigravity' | 'opencode',
    cwd: string,
    reload: boolean,
    scanDisk: () => CodexSkillOption[],
  ): CodexSkillOption[] => {
    const live = manager.skills(sessionId);
    if (live.length === 0) {
      sessionSkillDirCache.delete(sessionId);
      return scanDisk();
    }
    const dirSig = computeSkillDirSig(provider, cwd);
    const cached = sessionSkillDirCache.get(sessionId);
    if (reload) {
      const disk = scanDisk();
      if (dirSig !== null) {
        sessionSkillDirCache.set(sessionId, { cwd, provider, dirSig, extraDiskSkills: disk });
      }
      return mergeUniqueSkills(live, disk);
    }
    if (dirSig === null) return live;
    if (!cached || cached.cwd !== cwd || cached.provider !== provider) {
      sessionSkillDirCache.set(sessionId, { cwd, provider, dirSig, extraDiskSkills: null });
      return live;
    }
    if (cached.dirSig !== dirSig) {
      const disk = scanDisk();
      sessionSkillDirCache.set(sessionId, { cwd, provider, dirSig, extraDiskSkills: disk });
      return mergeUniqueSkills(live, disk);
    }
    return cached.extraDiskSkills ? mergeUniqueSkills(live, cached.extraDiskSkills) : live;
  };
  const listSessionSkills = async (sessionId: string, reload = false): Promise<CodexSkillOption[]> => {
    const info = sessionInfo(sessionId);
    if (!info.capabilities.skills) return [];
    if (info.provider === 'codex') return requireCatalog().listSkills(info.cwd, reload);
    if (info.provider === 'claude') {
      const base = resolveSessionBaseSkills(sessionId, 'claude', info.cwd, reload, () => scanClaudeDisk(info.cwd));
      const pluginSkills = await listClaudePluginsSkills(reload, info.cwd);
      return pluginSkills.length === 0 ? base : mergeUniqueSkills(base, pluginSkills);
    }
    if (info.provider === 'antigravity' || info.provider === 'opencode') {
      const acpProvider = info.provider;
      const base = resolveSessionBaseSkills(sessionId, acpProvider, info.cwd, reload, () => scanAcpDisk(acpProvider, info.cwd));
      if (acpProvider !== 'antigravity') return base;
      const pluginSkills = await listAntigravityPluginsSkills(reload, info.cwd);
      return pluginSkills.length === 0 ? base : mergeUniqueSkills(base, pluginSkills);
    }
    return [];
  };
  // A message may only carry skills the provider listed for the session's folder and images saved for it here.
  const checkAttachments = async (sessionId: string, attachments: readonly AgentTurnAttachment[]) => {
    const info = sessionInfo(sessionId);
    const cwd = info.cwd;
    for (const attachment of attachments) {
      if (attachment.type === 'skill') {
        requireCapability(sessionId, 'skills', '技能');
        if (info.provider === 'codex') {
          if (!isAbsolute(attachment.path) || !await requireCatalog().findSkill(cwd, attachment.path)) {
            throw new Error(`技能 ${attachment.name} 不可用`);
          }
        } else if (info.provider === 'claude') {
          const found = findClaudeSkill(await listSessionSkills(sessionId), attachment)
            ?? findClaudeSkill(await listSessionSkills(sessionId, true), attachment);
          if (!found) throw new Error(`技能 ${attachment.name} 不可用`);
        } else if (info.provider === 'antigravity' || info.provider === 'opencode') {
          const found = findAcpSkill(await listSessionSkills(sessionId), attachment)
            ?? findAcpSkill(await listSessionSkills(sessionId, true), attachment);
          if (!found) throw new Error(`技能 ${attachment.name} 不可用`);
        } else {
          throw new Error(`技能 ${attachment.name} 不可用`);
        }
      } else {
        const path = resolve(attachment.path);
        if (isWebImage({ type: 'localImage', path }) && relative(imagesDir(sessionId), path) === basename(path)) {
          throw new Error('请通过网页引用重新添加标注');
        }
        if (!isInside(imagesDir(sessionId), path) || !existsSync(path)) throw new Error('附件已失效，请重新添加');
      }
    }
  };

  const collect = () => {
    if (!options.attachmentsDir || !options.attachmentClaims) return;
    void (async () => {
      // Wait for queued attachment claims and close timestamps to commit; if writes are failing,
      // skip GC rather than deleting files whose claims have not reached SQLite yet.
      if (options.history) await options.history.journal.flush();
      await collectAttachments({
        root: options.attachmentsDir!(), openSessions: new Set(manager.list().map((session) => session.id)),
        claims: options.attachmentClaims!, now: Date.now(),
      });
    })().catch((error) => console.warn('[agent-sessions] attachment cleanup skipped:', error));
  };
  // Images of sessions that no longer exist (closed, or dropped from history) are removed at start.
  const markup = new MarkupDeliveries();
  if (!options.skipAttachmentCleanup && options.attachmentClaims && options.attachmentsDir && existsSync(options.attachmentsDir())) {
    const pending = new Set<string>();
    for (const session of manager.list()) {
      for (const message of session.queued ?? []) {
        markup.remember(message.markupRefs ?? []);
        for (const ref of message.markupRefs ?? []) if (ref.digest !== 'text') pending.add(session.id + '/web-' + ref.id + '.png');
      }
    }
    void reconcileMarkup(options.attachmentsDir(), options.attachmentClaims, pending)
      .catch(() => console.warn('[browser] screenshot cleanup deferred'));
  }
  if (!options.skipAttachmentCleanup && options.attachmentClaims) collect();
  else if (!options.skipAttachmentCleanup && options.attachmentsDir) {
    try {
      const known = new Set(manager.list().map((session) => session.id));
      for (const entry of readdirSync(options.attachmentsDir(), { withFileTypes: true })) {
        if (entry.isDirectory() && !known.has(entry.name)) {
          rmSync(join(options.attachmentsDir(), entry.name), { recursive: true, force: true });
        }
      }
    } catch {
      // No attachments folder yet.
    }
  }
  const secure = <T extends z.ZodTypeAny>(
    channel: string, schema: T, handler: (input: z.infer<T>) => Promise<Record<string, unknown>> | Record<string, unknown>, settings = false,
  ) => handleSecure(`agent-sessions:${channel}`, {
    stateWrite: STATE_WRITE_CHANNELS.has(channel),
    schema, authorize: settings ? (event) => authorize(event) === true || event.sender.id === settingsWindowSenderId() : authorize,
    authorizeError: 'Sender is not an authorized application window',
    handler: async (input) => {
      try {
        if (channel === 'send' || channel === 'enqueue' || channel === 'steer') {
          const text = (input as { text?: string }).text;
          if (text) assertForwardableMessage(text);
        }
        if (WRITE_CHANNELS.has(channel)) {
          const target = (input as { id?: unknown } | null)?.id;
          options.assertWritable?.(typeof target === 'string' ? target : null);
        }
        return { ok: true, ...(await handler(input)) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  secure('list', z.object({}).strict(), () => ({ sessions: manager.list(), revision: manager.sessionRevision }), true);
  secure('drivers', z.object({}).strict(), () => ({ drivers: options.drivers?.list() ?? [] }));
  // Read by the settings window (global defaults) and the Workstream settings tab.
  secure('harnesses', z.object({}).strict(), () => ({ harnesses: options.modelSettings?.harnesses() ?? [] }), true);
  secure('provider-models', z.object({ provider: z.enum(AGENT_DRIVER_IDS) }).strict(), async (input) => (
    options.modelSettings ? { ...await options.modelSettings.models(input.provider) } : { models: [], suggestions: [], efforts: [] }
  ), true);
  let inspecting = false;
  secure('runtime', z.object({ id: id.optional(), probe: z.boolean().optional() }).strict(), async (input) => {
    if (!options.inspectRuntime) throw new Error('当前客户端不支持运行环境检查');
    if (inspecting) throw new Error('诊断正在进行，请稍候');
    const cwd = input.id ? sessionCwd(input.id) : ctx.getCurrentCwd() ?? options.runtimeCwd?.();
    if (!cwd || !isAbsolute(cwd)) throw new Error('请先选择项目文件夹');
    inspecting = true;
    try { return { report: await options.inspectRuntime(cwd, input.probe === true) }; }
    finally { inspecting = false; }
  }, true);
  secure('runtime-config', z.object({}).strict(), () => {
    options.revealRuntimeConfig?.();
    return {};
  }, true);
  secure('reload-tools', targetSchema, async (input) => {
    const result = await manager.reloadTools(input.id);
    if (!result.ok) throw new Error(result.error);
    return {};
  }, true);
  const driverInstalled = (provider: AgentDriverId): boolean => {
    if (options.isDriverInstalled) return options.isDriverInstalled(provider);
    if (!options.drivers) return true;
    if (options.drivers.has && !options.drivers.has(provider)) return false;
    return options.drivers.list().some((driver) => driver.id === provider && driver.installed);
  };
  secure('create', createSchema, async (input) => {
    const cwd = input.cwd ?? ctx.getCurrentCwd();
    if (!cwd || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error('请选择一个项目文件夹后再新建会话');
    }
    if (input.provider && !driverInstalled(input.provider)) {
      throw new Error('这台电脑没有安装对应的 CLI');
    }
    const session = await manager.createOptimistic({
      cwd, policy: input.policy ?? 'workspace-write', model: input.model, effort: input.effort, network: input.network,
      ...(input.permission ? { permission: input.permission } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
    });
    seedSkillDirBaseline(session);
    return { session };
  });
  secure('send', sendSchema, async ({ id: sessionId, ...message }) => {
    if (message.attachments?.length) await checkAttachments(sessionId, message.attachments);
    const delivery = await manager.send(sessionId, message);
    if (delivery.status !== 'accepted') throw new Error(delivery.reason);
    return {};
  });
  secure('enqueue', enqueueSchema, async ({ id: sessionId, webImages: images, ...message }) => {
    if (message.attachments?.length) await checkAttachments(sessionId, message.attachments);
    if (images?.length) {
      if (images.some((image) => image.source.startsWith('aha-widget://') &&
          !options.ownsWidget?.(sessionId, new URL(image.source).host))) throw Error('画布只能引用到原会话');
      if(images.some(i=>i.dataUrl)){
        const owner = requireCapability(sessionId, 'images', '图片');
        const models = owner.provider === 'codex' && catalog ? await catalog.listModels() : manager.models(sessionId);
        const selected = message.model ?? requireCapability(sessionId, 'images', '图片').model;
        const model = models.find(m => selected ? m.id === selected || m.model === selected : m.isDefault);
        if (model && !model.images) throw Error('当前模型不接收图片，请切换模型后重试');
      }
      const info = sessionInfo(sessionId);
      options.assertWritable?.(sessionId);
      if (info.status === 'closed' || info.handoff || message.hostComposed) throw Error('会话已不可写');
      return markup.submit(sessionId, imagesDir(sessionId), images, (items, refs) =>
        manager.enqueue(sessionId, { ...message, attachments: [...(message.attachments ?? []), ...items] }, refs));
    }
    const result = await manager.enqueue(sessionId, message);
    if (!result.ok) throw new Error(result.error);
    return { queued: result.queued };
  });
  secure('unqueue', unqueueSchema, (input) => {
    // No await between preflight and removal. Failed reads must not consume the message.
    const queued = options.attachmentsDir && manager.sessionInfo(input.id)?.queued.find(q => q.id === input.messageId);
    const finish = queued && markup.prepareTake(input.id, imagesDir(input.id), queued.attachments, input.discard, input.webBudget, queued.markupRefs);
    const message = manager.unqueue(input.id, input.messageId);
    if (!message) throw new Error('这条消息已经发出或已移除');
    return { message: finish ? { ...message, ...finish() } : message };
  });
  secure('resume-queue', targetSchema, (input) => {
    if (!manager.resumeQueue(input.id)) throw new Error('会话不存在');
    return {};
  });
  // Codex lists models from its catalog; other drivers list what their live process offered.
  secure('models', modelsSchema, async (input) => {
    const info = input.id ? sessionInfo(input.id) : null;
    if (info && info.provider !== 'codex') return { models: info.capabilities.models ? manager.models(info.id) : [] };
    return { models: await requireCatalog().listModels() };
  });
  secure('rate-limits', z.object({}).strict(), async () => ({ limits: await requireCatalog().readRateLimits() }));
  secure('skills', catalogSchema, async (input) => ({
    skills: await listSessionSkills(input.id, input.reload),
  }));
  secure('set-skill-enabled', skillSwitchSchema, async (input) => {
    const info = requireCapability(input.id, 'skills', '技能');
    if (info.provider !== 'codex') throw new Error('当前会话驱动不支持在此启停技能');
    await requireCatalog().setSkillEnabled(info.cwd, input.path, input.enabled);
    return {};
  });
  secure('plugins', catalogSchema, async (input) => {
    const info = sessionInfo(input.id);
    if (!info.capabilities.plugins) return { plugins: [] };
    if (info.provider === 'antigravity') {
      return { plugins: await listAntigravityPlugins(input.reload, info.cwd) };
    }
    if (info.provider === 'claude') {
      return { plugins: await listClaudePlugins(input.reload, info.cwd) };
    }
    return { plugins: await requireCatalog().listPlugins(info.cwd) };
  });
  secure('set-plugin-enabled', pluginSwitchSchema, async (input) => {
    const info = requireCapability(input.id, 'plugins', '插件');
    if (info.provider === 'antigravity') {
      await setAntigravityPluginEnabled(input.pluginId, input.enabled, info.cwd);
      return {};
    }
    if (info.provider === 'claude') {
      await setClaudePluginEnabled(input.pluginId, input.enabled, info.cwd);
      return {};
    }
    throw new Error('当前会话驱动不支持在此启停插件');
  });
  // `@` searches the session's folder itself, so it works the same for every driver.
  secure('search-files', searchSchema, async (input) => ({
    files: input.query.trim() ? await fileSearch.search(sessionCwd(input.id), input.query.trim()) : [],
  }));
  secure('attach-image', imageSchema, (input) => {
    sessionCwd(input.id);
    const bytes = Buffer.from(input.data, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('图片不能超过 10MB');
    const dir = imagesDir(input.id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${randomUUID()}${IMAGE_EXTENSIONS[input.mime]}`);
    writeFileSync(path, bytes);
    return { attachment: { type: 'localImage', path, name: basename(input.name) } };
  });
  // Any other file keeps its own name (inside a fresh folder), since the agent reads it by path.
  secure('attach-file', fileSchema, (input) => {
    sessionCwd(input.id);
    const bytes = Buffer.from(input.data, 'base64');
    if (!bytes.length) throw new Error('文件是空的或无法读取');
    if (bytes.length > MAX_FILE_BYTES) throw new Error('文件不能超过 20MB');
    const dir = join(imagesDir(input.id), randomUUID());
    mkdirSync(dir, { recursive: true });
    const name = safeFileName(input.name);
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return { attachment: { type: 'file', path, name } };
  });
  secure('steer', z.object({ id, expectedTurnId: z.string().min(1).max(200), text: z.string().trim().min(1).max(512_000) }).strict(),
    (input) => manager.steer(input.id, input.expectedTurnId, input.text));
  secure('set-permission', setPermissionSchema, async (input) => {
    const result = await manager.setPermission(input.id, input.permission);
    if (!result.ok) throw new Error(result.error);
    return { permission: result.permission, effective: result.effective, pending: result.pending };
  });
  secure('approve-auto-review-denial', approveDenialSchema, async (input) => {
    const result = await manager.approveAutoReviewDenial(input.id, input.denialId);
    if (!result.ok) throw new Error(result.error);
    return {};
  });
  secure('interrupt', targetSchema, async (input) => ({ interrupted: await manager.interrupt(input.id) }));
  secure('respond', respondSchema, (input) => {
    if (!manager.respond(input.id, input.requestId, input.allow, input.reason)) throw new Error('这个授权请求已经结束');
    return {};
  });
  secure('answer', answerSchema, (input) => {
    if (!manager.answer(input.id, input.requestId, input.answers)) throw new Error('这个提问已经结束，或还有问题没有回答');
    return {};
  });
  secure('close', targetSchema, async (input) => {
    if (options.confirmClose && !await options.confirmClose(input.id)) throw Error('已取消删除，画布仍在原会话中');
    sessionSkillDirCache.delete(input.id);
    await manager.close(input.id);
    if (options.attachmentClaims) collect();
    else if (options.attachmentsDir) rmSync(imagesDir(input.id), { recursive: true, force: true });
    return {};
  });
  secure('rename', renameSchema, async (input) => {
    const result = await manager.rename(input.id, input.title);
    if (!result.ok) throw new Error(result.error);
    return { synced: result.synced };
  });
  secure('handoff', targetSchema, async (input) => {
    const terminal = options.terminal;
    if (!terminal) throw new Error('当前环境无法打开终端');
    const handoff = await manager.handoffToTerminal(input.id);
    if (!handoff.ok) throw new Error(handoff.error);
    let pane: { ptyId: string; cwd?: string };
    try {
      pane = await terminal.open({ cliId: handoff.cliId, args: handoff.args, cwd: handoff.cwd, notice: handoff.notice });
    } catch (error) {
      // Nothing took the conversation, so it stays here.
      manager.cancelTerminalOpen(input.id);
      throw error;
    }
    manager.bindHandoff(input.id, pane.ptyId);
    return { ptyId: pane.ptyId, cliId: handoff.cliId, cwd: pane.cwd ?? handoff.cwd };
  });
  secure('reclaim', targetSchema, (input) => {
    const result = manager.reclaim(input.id, (ptyId) => options.terminal?.isAlive(ptyId) ?? true);
    if (!result.ok) throw new Error(result.error);
    return {};
  });
  secure('goal', goalSchema, async (input) => {
    requireCapability(input.id, 'goal', ' /goal');
    const result = await manager.runGoal(input.id, input.action);
    if (!result.ok) throw new Error(result.error);
    return { goal: result.goal, message: result.message };
  });
  secure('upload-feedback', feedbackSchema, async (input) => {
    requireCapability(input.id, 'feedback', ' /feedback');
    const result = await manager.uploadFeedback(
      input.id,
      input.reason,
      catalog ? (tid, reason) => catalog.uploadFeedback(tid, reason) : undefined,
    );
    if (!result.ok) throw new Error(result.error);
    return { feedbackId: result.feedbackId };
  });
  secure('history', historySchema, async (input) => {
    const provider = input.provider ?? 'codex';
    if (provider === 'claude') {
      if (input.archived) return { threads: [], nextCursor: null };
      return listClaudeThreads({ cwd: input.cwd, search: input.search, cursor: input.cursor });
    }
    if (provider === 'antigravity' || provider === 'opencode') {
      if (input.archived) return { threads: [], nextCursor: null };
      return listAcpThreads(provider, { cwd: input.cwd, search: input.search, cursor: input.cursor });
    }
    if (provider !== 'codex') throw new Error('当前会话驱动不支持读取会话历史');
    return requireCatalog().listThreads(input);
  });
  secure('open-history', openHistorySchema, async (input) => {
    const provider = input.provider ?? 'codex';
    if (provider === 'claude') {
      const thread = readClaudeThread(input.threadId, input.cwd);
      const cwd = thread.summary.cwd;
      if (!cwd || !isAbsolute(cwd) || !existsSync(cwd)) throw new Error('这个会话的项目文件夹已不存在');
      return {
        session: manager.adopt({
          provider: 'claude',
          providerSessionId: thread.summary.id,
          cwd,
          title: thread.summary.title,
          policy: input.policy,
          model: thread.summary.model,
          effort: thread.summary.effort,
          timeline: (sessionId) => claudeThreadTimeline(sessionId, thread, {
            model: thread.summary.model,
            readOnly: input.policy === 'read-only',
          }),
        }),
      };
    }
    if (provider === 'antigravity' || provider === 'opencode') {
      const cwd = input.cwd ?? ctx.getCurrentCwd() ?? '';
      if (!cwd || !isAbsolute(cwd) || !existsSync(cwd)) throw new Error('这个会话的项目文件夹已不存在');
      const thread = await loadAcpThread(provider, { sessionId: input.threadId, cwd, title: input.title });
      return {
        session: manager.adopt({
          provider,
          providerSessionId: thread.sessionId,
          cwd: thread.cwd,
          title: thread.title,
          policy: input.policy,
          model: thread.model,
          effort: null,
          timeline: (sessionId) => acpReplayTimeline(sessionId, provider, {
            providerSessionId: thread.sessionId,
            model: thread.model,
            readOnly: input.policy === 'read-only',
            updates: thread.updates,
          }),
        }),
      };
    }
    if (provider !== 'codex') throw new Error('当前会话驱动不支持打开会话历史');
    const thread = await requireCatalog().readThread(input.threadId);
    const cwd = typeof thread.cwd === 'string' ? thread.cwd : '';
    if (!cwd || !isAbsolute(cwd) || !existsSync(cwd)) throw new Error('这个会话的项目文件夹已不存在');
    const name = typeof thread.name === 'string' ? thread.name.trim() : '';
    const preview = typeof thread.preview === 'string' ? thread.preview : '';
    const title = name || preview.split(/\r?\n/u).map((line) => line.trim()).find(Boolean)?.slice(0, 60) || '未命名会话';
    const model = typeof thread.model === 'string' && thread.model ? thread.model : null;
    const effort = typeof thread.reasoningEffort === 'string' && thread.reasoningEffort ? thread.reasoningEffort : null;
    return {
      session: manager.adopt({
        provider: 'codex',
        providerSessionId: input.threadId, cwd, title, policy: input.policy, model, effort,
        timeline: (sessionId) => codexThreadTimeline(sessionId, thread, { model, readOnly: input.policy === 'read-only' }),
      }),
    };
  });
  secure('archive-history', archiveSchema, async (input) => {
    await requireCatalog().setThreadArchived(input.threadId, input.archived);
    return {};
  });
  secure('watch-timeline', z.object({ id: timelineHandle, visible: z.boolean() }).strict(), ({ id, visible }) => {
    if (visible) {
      background.delete(id);
      ctx.timelineWatches?.add(id);
    } else if (ctx.timelineWatches?.delete(id) && AGENT_SESSION_ID.test(id)) {
      // Preserve the latest decision state even if the full cache is evicted on hide.
      void manager.activity(id).then(summary => {
        if (summary) send('agent-sessions:activity', summary);
      }).catch(() => {});
    }
    return {};
  });
  secure('activity', targetSchema, async ({ id }) => ({ timeline: await manager.activity(id) }));
  secure('timeline', targetSchema, async (input) => ({ timeline: await manager.timeline(input.id) }));
  secure('live-output', z.object({
    token: z.string().uuid(), action: z.enum(['read', 'open', 'close']),
  }).strict(), ({ token, action }) => ({ output: ctx.liveCommandOutputs?.read(token, action) ?? null }));
  secure('timeline-page', pageSchema, async ({ id: handle, ...input }) => ({
    page: options.history ? await options.history.page(handle, input) : await manager.timelinePage(handle, input),
  }));
  secure('timeline-text', textSchema, async ({ id: handle, ...input }) => ({
    text: options.history ? await options.history.text(handle, input) : await manager.timelineText(handle, input),
  }));

  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  // Session timeline patches share the Worker timeline shape so one renderer model serves both.
  const patches = new WorkerTimelinePatchCoalescer((patch) => send('agent-sessions:timeline-patch', patch), 40, ctx.liveCommandOutputs, ctx.timelineWatches);
  // Hidden conversations only need small activity snapshots. Keep approvals and
  // terminal transitions immediate, and coalesce progress before copying any data.
  const background = new Map<string, import('../orchestration/worker-timeline.js').WorkerTimeline>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flushActivity = () => {
    timer = undefined;
    for (const timeline of background.values()) send('agent-sessions:activity', timeline.activity());
    background.clear();
  };
  const offTimeline = manager.onTimelineChange((change) => {
    if (!ctx.liveWindow() || patches.push(change)) return;
    const { timeline, turn, item } = change;
    const id = timeline.workerHandle;
    if (item?.kind === 'approval' || (turn && turn.status !== 'running' && !item)) {
      background.delete(id);
      send('agent-sessions:activity', timeline.activity());
    } else {
      background.set(id, timeline);
      timer ??= setTimeout(flushActivity, 150);
    }
  });
  const offSessions = manager.onSessionChange((change) => {
    for (const id of change.removed) {
      background.delete(id);
      ctx.timelineWatches?.delete(id);
      sessionSkillDirCache.delete(id);
    }
    for (const session of change.upsert) {
      if (session.status === 'starting' || session.status === 'suspended' || session.status === 'closed') {
        sessionSkillDirCache.delete(session.id);
      } else if (session.status === 'idle' && !sessionSkillDirCache.has(session.id)) {
        seedSkillDirBaseline(session);
      }
    }
    send('agent-sessions:changed', change);
    const settingsWin = getSettingsWindow();
    if (settingsWin) settingsWin.webContents.send('agent-sessions:changed', change);
  });

  return {
    checkAttachments,
    dispose: () => {
      if (timer) clearTimeout(timer);
      background.clear();
      sessionSkillDirCache.clear();
      ctx.timelineWatches?.clear();
      offTimeline();
      offSessions();
      offGitRefresh();
      fileSearch.dispose();
      ctx.liveCommandOutputs?.clear();
      patches.dispose();
    },
  };
}

import { ipcMain } from 'electron'
import { z } from 'zod'
import { brainContext, type BrainHostDeps } from '../project-brain-host.js'
import { BrainCommands, isBrainWrite, type BrainInvalidation } from '../project-brain/commands.js'
import type { BrainProjects } from '../project-brain/projects.js'
import type { BrainUsage } from '../project-brain/usage.js'
import type { IpcContext } from './context.js'
import { handleSecure, mainWindowSenderPolicy } from './validators.js'

const id = z.string().min(1).max(256)
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('session'), id }),
  z.strictObject({ kind: z.literal('agent'), id, workstreamId: id }),
  z.strictObject({ kind: z.literal('member'), id, swarmId: id }),
])
const input = z.strictObject({ target, text: z.string().min(1).max(12000) })
const listInput = z.strictObject({ target })
// Usage errors name the subcommand being typed; `fill` is a template the composer can insert.
const usages: Record<string, { error: string; fill: string }> = {
  propose: { error: '写法：/brain 记住：要记住的内容，或 /brain propose 标题 | 理由。', fill: '/brain 记住：' },
  list: { error: '可用 /brain list active（默认）、/brain list pending 或 /brain list all。', fill: '/brain list ' },
  search: { error: '请在 /brain 后写要搜索的关键词。', fill: '/brain ' },
  show: { error: '请写条目短 ID（至少 6 位），例如 /brain show 1a2b3c4d。输入 /brain show 加空格后可从列表选择。', fill: '/brain show ' },
  history: { error: '请写条目短 ID，例如 /brain history 1a2b3c4d。', fill: '/brain history ' },
  quote: { error: '请写一条已生效记忆的短 ID，例如 /brain quote 1a2b3c4d。', fill: '/brain quote ' },
  purge: { error: '请写条目短 ID，例如 /brain purge 1a2b3c4d。', fill: '/brain purge ' },
  export: { error: '写法：/brain me export。只有全局偏好可以导出。', fill: '/brain me export' },
  import: { error: '写法：/brain me import <导出的 JSON>。只有全局偏好可以导入。', fill: '/brain me import ' },
  irrelevant: { error: '请写一条已生效记忆的短 ID，例如 /brain irrelevant 1a2b3c4d。', fill: '/brain irrelevant ' },
  approve: { error: '请写待审条目或修改建议的短 ID，例如 /brain approve 1a2b3c4d（@r 修订号可省略）。改后批准写作 /brain approve <ID> 新标题 | 新正文。', fill: '/brain approve ' },
  reject: { error: '请写待审条目或修改建议的短 ID，例如 /brain reject 1a2b3c4d。', fill: '/brain reject ' },
  revoke: { error: '请写已确认条目的短 ID，例如 /brain revoke 1a2b3c4d。', fill: '/brain revoke ' },
  verify: { error: '请写已确认条目的短 ID，例如 /brain verify 1a2b3c4d。', fill: '/brain verify ' },
  edit: { error: '写法：/brain edit <条目> <新正文>。从列表选择条目会自动带出当前正文。', fill: '/brain edit ' },
  retitle: { error: '写法：/brain retitle <条目> <新标题>。', fill: '/brain retitle ' },
  rewrite: { error: '写法：/brain rewrite <条目> <新标题> | <新正文>，| 的任一侧可以留空。', fill: '/brain rewrite ' },
  scope: { error: '写法：/brain scope <条目> project，或 branch=main platform=windows task=TASK-1。', fill: '/brain scope ' },
  rank: { error: '写法：/brain rank <条目> <硬约束 0/1> <常驻 0/1> <优先级 0–100>，例如 1 0 80。', fill: '/brain rank ' },
  batch: { error: '请写批次短 ID，例如 /brain batch 1a2b3c4d。可用 /brain list pending 查找。', fill: '/brain batch ' },
  select: { error: '写法：/brain select <批次> <要批准的条目 ID…> 或 none。建议在批次卡片中勾选。', fill: '/brain batch ' },
  confirm: { error: '写法：/brain confirm <预览码>。预览码在预览卡片中。', fill: '/brain confirm ' },
  link: { error: '写法：/brain link <需复核的条目> <待审候选>。候选须带有当前能核对通过的依据。', fill: '/brain link ' },
  restore: { error: '请写已撤销条目的短 ID，例如 /brain restore 1a2b3c4d。', fill: '/brain restore ' },
}
const errors: Record<string, string> = {
  brain_no_repo: '当前会话目录不属于 Git 仓库。',
  brain_user_layer_action: '全局偏好支持：/brain me（列表）、/brain me 记住：内容、/brain me <关键词>，以及 approve、reject、revoke、edit、retitle、show、history、purge。',
  brain_import_invalid: '导入内容无法识别。请粘贴 /brain me export 生成的完整 JSON（最多 100 条）。',
  brain_global_ineligible: '只有已确认、适用于整个项目且不依赖代码依据的记忆才能设为全局偏好。',
  brain_unbound: '没有可用的项目绑定。搬迁后请在主会话用 /brain projects 查看。',
  brain_member_read_only: '成员视图只支持 /brain list 和 /brain show。',
  brain_unavailable: '记忆当前不可写。备份隔离期间可用 /brain recover 审核或 /brain purge 清除。',
  brain_registry_isolated: '本机项目注册表已隔离，请用 /brain recover registry 审核备份。',
  brain_credential_rejected: '内容疑似包含凭据，已拦截。请移除敏感信息。',
  brain_stale: '目标已变化，请重新查看最新修订。',
  brain_preview_invalid: '预览码已失效，请重新预览。',
  brain_missing: '条目不存在或当前不可见。',
  brain_ambiguous_id: '短 ID 匹配到多条记忆，请多输入几位。',
  brain_usage: '命令格式有误。输入 /brain 查看用法。',
  brain_scope_platform: '无法识别的平台。可用 win32（windows）、darwin（mac）、linux 等 Node 平台名。',
  brain_scope_branch: '分支名不合法，请填写 Git 分支名，例如 branch=main。',
  brain_invalid_change: '内容或修订号无效，请检查后重试。',
  brain_invalid_preview: '无法预览，请检查条目 ID 和选项。',
  brain_empty_batch: '该批次不存在或已经审完。请用 /brain list pending 查看待审条目。',
  brain_invalid_selection: '勾选项与当前批次不符，请重新打开批次。',
  brain_registry_not_isolated: '项目注册表没有待复核的备份，无需恢复。',
  brain_relink_stale: '原项目或目标目录已变化，请重新预览重绑。',
  brain_pending_limit: '待审候选已达上限，请先处理已有候选。',
  brain_purge_incomplete: '清除尚未完成，项目仍处于隔离状态。请用 /brain retry 重试。',
  brain_backup_invalid: '备份目录或文件异常，请检查后用 /brain retry 重试。',
  brain_person_required: '需要本人在当前会话重新提交操作。',
  brain_clock_regressed: '本机时间早于记录时间，请校准时间后重试。',
  brain_batch_size: '每次可提取 1 至 100 条候选。',
  brain_candidate_invalid: '标题限 200 字，正文限 8192 字，请检查内容。',
  brain_submission_used: '本次操作已处理，请重新提交。',
  brain_pending_required: '请检查候选状态。种子条目需要通过 /brain batch 批量确认。',
  brain_confirmed_required: '此操作仅适用于本人已确认的记忆。',
  brain_read_only: '记忆快照不可写，请检查版本和本地文件。',
  brain_registry_read_only: '项目注册表不可写，请检查版本和本地文件。',
  brain_context_changed: '会话或项目已变化，请重新查看。',
  brain_session_unavailable: '当前会话不可用或处于只读状态。',
  brain_purge_pending: '清除尚未完成，请用 /brain retry 重试。',
  brain_relink_conflict: '目标项目有冲突，不能重绑。',
  brain_history_unavailable: '无法读取 Git 历史，请检查仓库是否有提交。',
  brain_change_decided: '这条修改建议已经处理过，请刷新后查看。',
  brain_change_stale: '这条修改建议已过期：目标已被修改、撤销或设为特殊规则。原条目不变。',
  brain_change_evidence: '原条目的依据当前无法核验，暂不能采纳修改。请先查看原条目并复核依据后重试。',
  brain_changes_paused: '项目记忆接近容量上限，已暂停新的修改建议。请先清理不再需要的记忆。',
  brain_too_large: '项目记忆已达容量上限，本次修改未保存。请先清理不再需要的记忆。',
  brain_changes_unsupported: '当前项目记忆不支持修改建议。',
  brain_maintenance_off: '记忆维护功能未开启：已保存的维护建议可以查看或驳回，暂不能采纳；关联与恢复也不可用。',
  brain_link_unknown: '原条目的依据暂时无法判断（超时或工作树不可用），不能据此替换。请稍后重试。',
  brain_link_not_review: '只有依据需复核的已确认条目才能用新候选更新。',
  brain_link_evidence: '候选必须带有依据，且依据在当前工作树核对通过。',
  brain_link_invalid: '不能把条目关联到自身，候选也必须带有依据。',
  brain_revoked_required: '只有已撤销的条目可以恢复为待审候选。',
  brain_replacement_invalid: '替代条目不存在或已不再生效。',
  brain_too_many_refs: '依据总数将超过 20 条，不能采纳。',
  brain_evidence_unverifiable: '当前分支或工作树证据不满足核验条件（提交不在历史、文件缺失、符号缺失或任务异常），无法更新基线。',
}

export function registerBrainIpc(ctx: IpcContext, deps: BrainHostDeps & { projects?: BrainProjects; usage?: BrainUsage }, invalidate?: () => void,
  changed?: (change: BrainInvalidation) => void) {
  const { resolve, tasks } = brainContext(deps, ctx.workstreamService)
  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow()
    if (win && !win.isDestroyed?.() && !win.webContents.isDestroyed?.()) {
      win.webContents.send?.(channel, payload)
    }
  }
  // `invalidate` drops receipts and quotes; `changed` only tells list views to reload.
  const notifyInvalidated = (change: BrainInvalidation) => {
    changed?.(change)
    send('project-brain:invalidate', change)
  }
  const commands = new BrainCommands(deps.projects ?? deps.root, { secrets: deps.secrets }, tasks, notifyInvalidated, deps.usage)
  handleSecure('project-brain:command', {
    authorize: mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null), schema: input,
    handler: async ({ target, text }) => {
      try {
        return { ok: true, ...await commands.run(() => resolve(target), text) }
      } catch (error) {
        const code = error instanceof Error && /^brain_[a-z_]+$/.test(error.message) ? error.message : 'brain_failed'
        const hint = code.startsWith('brain_usage_') ? usages[code.slice('brain_usage_'.length)] : undefined
        if (hint) return { ok: false, error: hint.error, fill: hint.fill }
        return { ok: false, error: errors[code] ?? '本地命令未完成，请重新查看后操作。' }
      } finally {
        // Reads and previews do not change content. A failed purge can still leave a journal.
        if (isBrainWrite(text)) {
          invalidate?.()
          send('project-brain:changed', {})
        }
      }
    },
  })
  handleSecure('project-brain:entries', {
    authorize: mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null), schema: listInput,
    handler: async ({ target }) => {
      try {
        const entries = await commands.entries(() => resolve(target))
        return { ok: true, entries, ...(commands.maintenance ? { maintenance: true } : {}) }
      } catch {
        return { ok: false, error: '无法读取项目记忆列表。' }
      }
    },
  })
  handleSecure('project-brain:overview', {
    authorize: mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null), schema: listInput,
    handler: async ({ target }) => {
      try {
        return { ok: true, overview: await commands.overview(() => resolve(target)) }
      } catch (error) {
        const code = error instanceof Error && /^brain_[a-z_]+$/.test(error.message) ? error.message : 'brain_failed'
        return { ok: false, error: errors[code] ?? '无法读取项目记忆。' }
      }
    },
  })
  return () => {
    ipcMain.removeHandler('project-brain:command')
    ipcMain.removeHandler('project-brain:entries')
    ipcMain.removeHandler('project-brain:overview')
  }
}

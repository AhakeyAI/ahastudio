import { ipcMain } from 'electron'
import { z } from 'zod'
import { brainContext, type BrainHostDeps } from '../project-brain-host.js'
import { BrainCommands, type BrainInvalidation } from '../project-brain/commands.js'
import type { BrainProjects } from '../project-brain/projects.js'
import type { IpcContext } from './context.js'
import { handleSecure, mainWindowSenderPolicy } from './validators.js'

const id = z.string().min(1).max(256)
const input = z.strictObject({
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('session'), id }),
    z.strictObject({ kind: z.literal('agent'), id, workstreamId: id }),
    z.strictObject({ kind: z.literal('member'), id, swarmId: id }),
  ]),
  text: z.string().min(1).max(12000),
})
const errors: Record<string, string> = {
  brain_no_repo: '当前会话目录不属于 Git 仓库。',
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
  brain_evidence_unverifiable: '当前分支或工作树证据不满足核验条件（提交不在历史、文件缺失、符号缺失或任务异常），无法更新基线。',
}

export function registerBrainIpc(ctx: IpcContext, deps: BrainHostDeps & { projects?: BrainProjects }, invalidate?: () => void,
  changed?: (change: BrainInvalidation) => void) {
  const { resolve, tasks } = brainContext(deps, ctx.workstreamService)
  const notifyInvalidated = (change: BrainInvalidation) => {
    changed?.(change)
    const win = ctx.liveWindow()
    if (win && !win.isDestroyed?.() && !win.webContents.isDestroyed?.()) {
      win.webContents.send?.('project-brain:invalidate', change)
    }
  }
  const commands = new BrainCommands(deps.projects ?? deps.root, { secrets: deps.secrets }, tasks, notifyInvalidated)
  handleSecure('project-brain:command', {
    authorize: mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null), schema: input,
    handler: async ({ target, text }) => {
      try {
        return { ok: true, ...await commands.run(() => resolve(target), text) }
      } catch (error) {
        const code = error instanceof Error && /^brain_[a-z_]+$/.test(error.message) ? error.message : 'brain_failed'
        return { ok: false, error: errors[code] ?? '本地命令未完成，请重新查看后操作。' }
      } finally {
        // Reads and previews do not change content. A failed purge can still leave a journal.
        if (/^\s*\/brain[ \t]+(?:seed|propose|approve|reject|revoke|edit|retitle|verify|scope|rank|confirm|retry)\b/i.test(text)) {
          invalidate?.()
        }
      }
    },
  })
  return () => ipcMain.removeHandler('project-brain:command')
}

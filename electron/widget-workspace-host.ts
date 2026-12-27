import { homedir } from 'node:os';
import { redactText } from './diagnostics/redaction.js';
import type { WorkstreamService } from './workstream/workstream-service.js';
import { checkSharedSpacePath } from './workstream/shared-space-provider.js';
import { PRIORITY_FIELD, TASK_PRIORITIES, taskBlockerIds, type TaskPriority } from './workstream/workstream-task-deps.js';
import { SHARED_DOC_TEXT_MIMES, type Workstream, type WorkstreamAgent } from './workstream/workstream-types.js';
import { docsAndComments, summarizeWorkstream } from './workstream/workstream-view.js';
import { WIDGET_DOC_MAX, type WidgetWorkspacePort } from './widgets/widget-workspace.js';

const PATH_MARK = '<路径>';
const TAIL = String.raw`[^\s"'\`<>|，。；、（）()]*`;
// A blank belongs to a Windows path only when more of the path follows it ("C:\Users\Jane Doe\repo"). POSIX paths count
// only below a machine's own folders: "/api/users" in a task title is a route, not a file.
const ABSOLUTE_PATHS = new RegExp([
  String.raw`file:\/\/${TAIL}`,
  String.raw`(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/](?!\/)|\\\\[^\s\\/]+\\)${TAIL}(?: (?=[^\s\\/]+\\)${TAIL})*`,
  String.raw`(?<![\w.:/~-])(?:~|\/(?:Users|home|root|var|tmp|private|opt|etc|mnt|media|Volumes|usr|srv))\/${TAIL}`,
].join('|'), 'g');

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Masks credentials and absolute local paths, the Workstream's own folders first since those may hold blanks. */
function scrubber(folders: readonly (string | null | undefined)[]): (text: string) => string {
  const known = [...new Set(folders.filter((one): one is string => typeof one === 'string' && one.replace(/[\\/]+$/, '').length > 3))]
    .sort((a, b) => b.length - a.length)
    .map((one) => new RegExp(`${one.replace(/[\\/]+$/, '').split(/[\\/]+/).map(escaped).join(String.raw`[\\/]+`)}(?:[\\\\/]${TAIL}|(?![\\w-]))`, 'gi'));
  return (text) => {
    let out = redactText(text);
    for (const pattern of known) out = out.replace(pattern, PATH_MARK);
    return out.replace(ABSOLUTE_PATHS, PATH_MARK);
  };
}

const foldersOf = (ws: Workstream, agents: readonly WorkstreamAgent[]) =>
  [homedir(), ws.orchestratorCwd, ...ws.repos.map((repo) => repo.rootPath), ...agents.flatMap((agent) => [agent.cwd, agent.worktreePath])];

function priorityOf(value: unknown): TaskPriority {
  const text = String(value ?? '').toLowerCase() as TaskPriority;
  return TASK_PRIORITIES.includes(text) ? text : 'normal';
}

/** The read-only view of a Workstream its widgets get: every field is picked by name, nothing is passed through. */
export function createWidgetWorkspace(service: WorkstreamService): WidgetWorkspacePort {
  return {
    async snapshot(workstreamId) {
      await service.store.settleForRead();
      if (!service.store.getWorkstream(workstreamId)) return null;
      const { docs, docComments } = await docsAndComments(service, workstreamId);
      const ws = service.store.getWorkstream(workstreamId);
      if (!ws) return null;
      const agents = service.store.listAgents(ws.id, { includeArchived: true });
      const handles = new Map(agents.map((agent) => [agent.id, agent.handle]));
      const clean = scrubber(foldersOf(ws, agents));
      const comments = new Map<string, number>();
      for (const comment of docComments) comments.set(comment.docPath, (comments.get(comment.docPath) ?? 0) + 1);
      const { pendingAsks, waitingOnYou, attention } = summarizeWorkstream(service, ws.id);
      const { objective, usage } = service.objectives ? service.objectiveView(ws.id) : { objective: null, usage: null };
      return {
        workstream: { id: ws.id, title: clean(ws.title), goal: clean(ws.goal), status: ws.status },
        objective: objective && {
          status: objective.status, budgetUsed: usage?.followUps ?? 0, budgetLimit: objective.limits.maxFollowUps, criteriaCount: objective.criteria.length,
        },
        needsPerson: pendingAsks + waitingOnYou + attention.length,
        tasks: service.tasks.listTasks(ws.id).map((task) => ({
          id: task.id, title: clean(task.title), status: task.status, priority: priorityOf(task.fields?.[PRIORITY_FIELD]), blockedBy: taskBlockerIds(task),
          assigneeHandle: (task.assigneeAgentId && handles.get(task.assigneeAgentId)) || null,
        })),
        agents: agents.filter((agent) => !agent.archived).map((agent) => {
          const view = service.agentView(agent) as { pausedByPerson?: boolean; effectiveModel?: string };
          return {
            id: agent.id, handle: agent.handle, role: agent.role, status: agent.status, waitingOn: agent.waitingOn, paused: view.pausedByPerson === true,
            cli: agent.cliId, model: view.effectiveModel ?? agent.model,
          };
        }),
        docs: docs.map((doc) => ({
          path: doc.path, title: doc.path.split('/').at(-1)!, mime: doc.mime, updatedAt: doc.updatedAt, commentCount: comments.get(doc.path) ?? 0,
        })),
      };
    },
    async readDoc(workstreamId, path) {
      const check = checkSharedSpacePath(path);
      if (!check.ok) return 'only a relative path inside the Shared Space can be read';
      if (!service.store.getWorkstream(workstreamId)) return 'no such Workstream';
      // The listed size refuses a big document before its body is loaded; the body is measured again after it.
      const listed = (await docsAndComments(service, workstreamId)).docs.find((doc) => doc.path === check.path);
      const problem = (doc: { mime: string; sizeBytes: number }) => {
        if (!(SHARED_DOC_TEXT_MIMES as ReadonlySet<string>).has(doc.mime)) return 'only text documents can be read';
        return doc.sizeBytes > WIDGET_DOC_MAX ? 'the document is larger than 64 KiB' : null;
      };
      const early = listed && problem(listed);
      if (early) return early;
      const found = await service.space.getDoc(workstreamId, check.path);
      if (!found) return 'no such document';
      return problem({ mime: found.doc.mime, sizeBytes: found.content.length })
        ?? { path: found.doc.path, revision: found.doc.version, content: found.content.toString('utf8') };
    },
  };
}

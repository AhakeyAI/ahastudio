import { GIT_DELIVERY_TOOL_DEFS } from '../agent-runtime/git-delivery-tools.js';
import type { AgentToolDef } from '../agent-runtime/tool-defs.js';

const LINK_SCHEMA = {
  type: 'object',
  description: 'kind: session | pr | document | url | experiment | swarm, plus its target (sessionId, prUrl, path, url, swarmSessionId) and an optional label.',
  properties: {
    kind: { type: 'string', enum: ['session', 'pr', 'document', 'url', 'experiment', 'swarm'] },
    sessionId: { type: 'string' },
    prUrl: { type: 'string' },
    path: { type: 'string' },
    url: { type: 'string' },
    swarmSessionId: { type: 'string' },
    label: { type: 'string' },
    title: { type: 'string' },
    state: { type: 'string', enum: ['open', 'merged', 'closed'] },
  },
  required: ['kind'],
};

const FIELDS_SCHEMA = { type: 'object', description: 'Structured fields (string | number | boolean | null), e.g. severity, dedupeKey. priority and blockedBy are reserved scheduling fields (Orchestrator only).' };
const STATUS_SCHEMA = { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done', 'canceled'] };

/** Workstream MCP tools (Orchestrators, sub-agents, the person): names must equal WORKSTREAM_TOOL_NAMES. */
export const WORKSTREAM_TOOL_DEFS: Record<string, AgentToolDef> = {
  CreateTask: {
    description: 'Create a Workstream task (TASK-N) for work that does not start now. For work you hand out right away, SpawnAgent(taskTitle) opens the task itself. Listeners may only file new proposals or alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        notes: { type: 'string', description: 'Markdown spec and acceptance criteria.' },
        status: STATUS_SCHEMA,
        repoId: { type: 'string' },
        executionMode: { type: 'string', enum: ['standalone', 'swarm'] },
        deliveryTarget: { type: 'string', enum: ['local-main', 'pr-only', 'none'] },
        stage: { type: 'string' },
        fields: FIELDS_SCHEMA,
        blockedBy: { type: 'array', items: { type: 'string' }, description: 'Task ids that must be done first (e.g. ["TASK-2"]). The host refuses to dispatch a blocked task and wakes you when it is unblocked. [] clears it.' },
        priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low'], description: 'Start order when sub-agent turns wait for a free slot (default normal).' },
        links: { type: 'array', items: LINK_SCHEMA },
      },
      required: ['title'],
    },
  },
  ListTasks: {
    description: 'List Workstream tasks with compact notesPreview (<= 240 chars) and pagination (default limit 50; excess done/canceled tasks fold unless statuses is specified). Use ReadTask for full notes. `unreadable` lists unreadable task files.',
    inputSchema: {
      type: 'object',
      properties: {
        statuses: { type: 'array', items: STATUS_SCHEMA },
        repoId: { type: 'string' },
        stage: { type: 'string' },
        query: { type: 'string' },
        includeDeleted: { type: 'boolean' },
        limit: { type: 'integer', description: 'Max tasks per page (default 50, max 200).' },
        cursor: { type: 'string', description: 'Pagination cursor from the previous response.' },
        includeNotes: { type: 'boolean', description: 'Include full markdown notes instead of <=240-char notesPreview (default false).' },
      },
    },
  },
  ReadTask: {
    description: 'Read one task with its notes, fields and links; blockedBy / openBlockers list its prerequisite tasks and the ones not done yet.',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
  },
  UpdateTask: {
    description: 'Update a task. Task agents may only update their own task (never to done); listeners may only append notes, fields or links (appendNotes).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        title: { type: 'string' },
        status: STATUS_SCHEMA,
        notes: { type: 'string', description: 'Replaces the notes.' },
        appendNotes: { type: 'string', description: 'Appends a dated note.' },
        stage: { type: 'string' },
        fields: FIELDS_SCHEMA,
        blockedBy: { type: 'array', items: { type: 'string' }, description: 'Task ids that must be done first (e.g. ["TASK-2"]). The host refuses to dispatch a blocked task and wakes you when it is unblocked. [] clears it.' },
        priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low'], description: 'Start order when sub-agent turns wait for a free slot (default normal).' },
        removeFields: { type: 'array', items: { type: 'string' } },
        repoId: { type: 'string' },
        assigneeAgentId: { type: 'string' },
        executionMode: { type: 'string', enum: ['standalone', 'swarm'] },
        deliveryTarget: { type: 'string', enum: ['local-main', 'pr-only', 'none'] },
        addLinks: { type: 'array', items: LINK_SCHEMA },
        removeLinks: { type: 'array', items: LINK_SCHEMA },
      },
      required: ['taskId'],
    },
  },
  DeleteTask: {
    description: 'Soft-delete a task created by mistake or a duplicate (hidden from lists; its number is never reused). Finished or abandoned work goes to done / canceled instead.',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
  },
  SpawnAgent: {
    description: 'Start a standalone task agent (or a read-only listener) with a brief. Returns immediately; the agent reports back with SendMessage when done or blocked. Writable code agents get their own Git worktree, created in the background (workspace: "preparing"); the brief starts once it exists, and a failure is reported to you. The result returns the cliId / model / effort actually used: the person\'s model settings win over yours, and modelNotes says what was ignored. `queuedFor` says why it cannot start yet; it starts on its own. readOnly on a CLI that cannot enforce it runs in a separate worktree of the committed code instead (inspectOnly). A blocked task (open blockedBy) is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Unique lowercase @handle.' },
        brief: { type: 'string' },
        taskTitle: { type: 'string', description: 'Opens the task for this work in the same call: this title, with the brief as its notes. Use it instead of CreateTask for work that starts now; never together with taskId.' },
        taskId: { type: 'string', description: 'An existing task.' },
        title: { type: 'string' },
        cli: { type: 'string', description: 'codex | claude | antigravity | grok | opencode | pi' },
        model: { type: 'string' },
        effort: { type: 'string' },
        repoId: { type: 'string' },
        readOnly: { type: 'boolean' },
        policyCap: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'full-auto', 'ask', 'accept-edits', 'auto', 'full-access'],
          description: 'Lower this agent below the Workstream ceiling; never above it. Legacy tiers (read-only | workspace-write | full-auto) or permission modes (ask | accept-edits | auto | full-access); read-only also makes the agent read-only.',
        },
        role: { type: 'string', enum: ['task-agent', 'listener'] },
        kind: {
          type: 'string',
          description: 'The agent\'s main deliverable; the person can choose a CLI / model / SOP skill per kind. One of research | review | test | other, or the exact name of a kind the person defined (listed in your instructions). research: read code or docs, find a cause, audit existing code or plan, without changing code. review: judge changes someone already made (a diff, a branch, another agent\'s work). test: mainly write or run tests, or reproduce a problem. other (default): everything else, including code changes that bring their own tests.',
        },
        skill: {
          type: 'string',
          description: 'Optional portable skill name (matching a SKILL.md directory in project or user skills) to inject with its references/ as this agent\'s SOP on its first turn. Overrides any skill bound to the task kind; paths are not allowed.',
        },
        integration: { type: 'boolean', description: 'Temporary integration agent: works in the GitMerge integration worktree to resolve a conflict, never commits or pushes. Archive it before GitMerge continue / abort / finalize.' },
      },
      required: ['handle', 'brief'],
    },
  },
  ListAgents: {
    description: 'List the Workstream agents with their status, waitingOn, turnCount, pending permission requests and unknown-outcome flags. `queuedFor` says why a pending agent has not started; `capacity` shows the running-turn caps, what is running per CLI and CLIs cooling down after a usage limit. `pausedByPerson`: until the person resumes it, SendMessage only queues and HandoffAgent, InterruptAgent and ArchiveAgent are refused (`paused_by_person`); keep the other work moving, and if they ask you to continue it, tell them to press 继续 on that agent or message it directly.',
    inputSchema: { type: 'object', properties: { includeArchived: { type: 'boolean' } } },
  },
  ReadAgentTranscript: {
    description: 'Read a sub-agent\'s recent turns (prompts, commands, tool calls, file changes, replies) to see what it did or where it is stuck, without messaging it: read it before you interrupt a silent agent, and instead of asking for progress. Pages by turn within a 24 KiB budget. Omit turnOffset for the latest turns: the page always ends with the newest turn, and hasOlder / prevTurnOffset page backwards. With turnOffset it reads forward from that turn; follow hasMore / nextTurnOffset. Works after a restart from the saved transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Agent id or @handle (task agent, listener or nested Swarm member).' },
        turnOffset: { type: 'integer', description: '0-based first turn to read forward from (default: the latest turns that fit, ending with the newest).' },
        limitTurns: { type: 'integer', description: 'Turns per page (default 5, max 20).' },
        includeThinking: { type: 'boolean', description: 'Include reasoning items (default false).' },
        maxBytes: { type: 'integer', description: 'UTF-8 byte budget for the returned turns (default and max 24576).' },
      },
      required: ['sessionId'],
    },
  },
  InspectAgentOutcome: {
    description: 'After a crash or a lost delivery, measure an agent\'s worktree diff and timeline and get a one-time ackToken bound to that snapshot. Review the returned diff and timeline, then SendMessage with acknowledgeUnknownOutcome=<ackToken> and a real instruction. Never for the orchestrator itself: only the person can clear your own unknown outcome.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Agent id or @handle.' } }, required: ['sessionId'] },
  },
  SendMessage: {
    description: 'Message an agent (returns immediately). Task agents and listeners may only message the orchestrator. While an agent\'s last outcome is unknown, pass acknowledgeUnknownOutcome=<ackToken> from InspectAgentOutcome. attachments: up to 8 absolute paths of regular files (images, PDF, ZIP, UTF-8 text; 20 MiB each, 50 MiB total) from your own workspace (Orchestrator: its project folders or the Shared File Space copy); the host copies them to the Shared File Space under system/attachments/ and lists them in the message.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Agent id or @handle (use "orchestrator" to report back).' },
        message: { type: 'string' },
        taskId: { type: 'string', description: 'Orchestrator only: hand this idle agent another open task (binds it and moves todo to in_progress).' },
        acknowledgeUnknownOutcome: { type: 'string' },
        attachments: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths to attach (max 8).' },
        steer: { type: 'boolean', description: 'Orchestrator only: inject the message into the target sub-agent\'s running turn without interrupting it (returns delivered="steered"); use it when a running agent heads the wrong way. If the agent is idle it starts normally; if its CLI cannot take a live steer right now the message is queued for its next turn (steerFallbackReason). delivered="steer_unknown" means it may already have arrived and was not re-sent; check with ReadAgentTranscript.' },
      },
      required: ['sessionId', 'message'],
    },
  },
  InterruptAgent: {
    description: 'Soft-interrupt the running turn of a sub-agent (drops its queued messages). Its conversation, worktree and credentials stay; it falls back to idle so you can redirect it with SendMessage right away. Only when the current turn must stop; otherwise correct it with SendMessage(steer=true). A no-op when it is idle.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Agent id or @handle.' } }, required: ['sessionId'] },
  },
  HandoffAgent: {
    description: 'Hand an idle sub-agent over to another installed CLI on the same worktree and branch (e.g. its CLI hit a usage limit, keeps stalling, or lacks a capability). Uncommitted changes, task, handle and timeline are kept; the host stops the old process, waits for its OS exit, and starts the new CLI in a fresh conversation with a handoff brief (task, git status / diff --stat, last 3 turns, reason, queued messages). Interrupt a running agent first; an unknown outcome needs acknowledgeUnknownOutcome from InspectAgentOutcome.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Agent id or @handle (task-agent or listener).' },
        targetCli: { type: 'string', description: 'Target installed CLI id (e.g. codex | claude | antigravity | grok | opencode | pi).' },
        model: { type: 'string', description: 'Optional model override for the target CLI.' },
        effort: { type: 'string', description: 'Optional effort override for the target CLI.' },
        reason: { type: 'string', description: 'Optional handoff reason / instructions for the incoming CLI (max 4000 chars).' },
        autoStart: { type: 'boolean', description: 'Default true: immediately wake the new CLI with the host-generated handoff packet. Set false to switch CLI without starting a turn yet.' },
        acknowledgeUnknownOutcome: { type: 'string', description: 'Optional ackToken from InspectAgentOutcome if the agent\'s last outcome was unknown.' },
      },
      required: ['sessionId', 'targetCli'],
    },
  },
  RenameAgent: {
    description: 'Rename a sub-agent when its responsibility changes. Refused when the person renamed it.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, title: { type: 'string' } },
      required: ['sessionId', 'title'],
    },
  },
  ArchiveAgent: {
    description: 'Archive an agent: its token is revoked and its process stopped. keepWorkspace (default true) keeps the worktree so SendMessage can revive it.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, keepWorkspace: { type: 'boolean' }, force: { type: 'boolean' } },
      required: ['sessionId'],
    },
  },
  AskUser: {
    description: 'Queue 1-4 decision questions for the person and return immediately (non-blocking). Keep working; the answer arrives as a high-priority wake (task agents: as a message on their own task; the Orchestrator then gets a short note, or the answer itself if it could not reach them). Ask only what the person alone can decide, and only when clear options exist: an open question belongs in the conversation (task agents: SendMessage to the Orchestrator). Put related decisions on one card with your recommendation, and take back a card you no longer need with WithdrawAskUser.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              header: { type: 'string', description: '<= 12 chars' },
              question: { type: 'string' },
              context: { type: 'string', description: 'Stakes and what you will do meanwhile.' },
              detailedContext: { type: 'string', description: 'Optional Markdown the person can expand under the question (<= 16000 chars): a comparison of the options, the evidence, or the exact wording / code / data being decided on.' },
              multiSelect: { type: 'boolean' },
              options: {
                type: 'array',
                items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label', 'description'] },
              },
            },
            required: ['header', 'question', 'context', 'options'],
          },
        },
        taskId: { type: 'string' },
        replacePending: { type: 'boolean' },
        supersedes: { type: 'array', items: { type: 'string' } },
      },
      required: ['questions'],
    },
  },
  RequestAttention: {
    description: 'Point the person at a Shared File Space document you wrote or changed and want reviewed (non-blocking). target is document://<path> or document://<path>#<heading-slug> (heading text in lower case, punctuation removed, spaces as -, -2 / -3 for repeats). The doc must exist; an unknown heading points at the top and the result lists the headings the doc has.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'One line (<= 300 chars) on why the person should look.' },
        target: { type: 'string', description: 'document://<path> or document://<path>#<heading-slug>' },
      },
      required: ['note', 'target'],
    },
  },
  ReportObjective: {
    description: 'The objective of this Workstream. status: "read" returns goal, criteria, limits and usage. "propose" suggests one (goal, criteria); nothing starts before the person approves, so show it in your reply and end the turn. "start" when the person approved your proposal, told you to go on with a paused objective, or said what is missing from a claimed one; accepted only in a turn their own later message started. "achieved" claims completion: one evidence entry per criterion, in order, saying what you checked yourself and what it showed; the person confirms or sends it back. "blocked" pauses it when nothing can go on without the person (reason: what is stuck and what you need); for a single decision use AskUser and keep working. While it is paused or out of budget, new sub-agent work is refused outside the person\'s own turns. After "achieved" stop and wait: only the person confirms it. Ordinary requests need no objective.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['read', 'propose', 'start', 'achieved', 'blocked'] },
        goal: { type: 'string', description: 'propose: the result to reach.' },
        criteria: { type: 'array', items: { type: 'string' }, description: 'propose: 1-12 results that can be checked (<= 500 chars each).' },
        limits: {
          type: 'object', description: 'propose: only the limits the person named; the others keep their defaults (10 follow-ups, 8 hours).',
          properties: { maxFollowUps: { type: 'integer' }, maxHours: { type: 'number' }, maxAgentTurns: { type: 'integer' } },
        },
        evidence: { type: 'array', items: { type: 'string' }, description: 'achieved: one entry per acceptance criterion, in order (<= 1000 chars each; link longer proof as document://<path>).' },
        reason: { type: 'string', description: 'blocked: what is stuck and what the person has to do. start: what the person decided or finds missing. (<= 1000 chars)' },
      },
      required: ['status'],
    },
  },
  WithdrawAskUser: {
    description: 'List or withdraw your pending AskUser cards. Omit askIds to list what is still pending (read-only); pass askIds to withdraw cards that are no longer needed (you found the answer, or the plan changed). Cards the person already answered or skipped are never changed and report not_found.',
    inputSchema: {
      type: 'object',
      properties: { askIds: { type: 'array', items: { type: 'string' } } },
    },
  },
  SpaceDoc: {
    description: 'Shared File Space. Prefer edit for small changes; publish a local image, PDF or ZIP with filePath, not base64. action: list (prefix?; Orchestrator: also localMirrorDir) | read (path, offsetLine?, offsetByte?, limitLines?; reads over 24 KiB return head/tail preview, totalLines and pagination guidance; Orchestrator: also localPath) | write (path, exactly one of content / contentBase64 / filePath, mime?, expectedVersion required when the doc exists) | edit (path, oldText, newText, baseVersion?) | delete (path, expectedVersion? — refused when the doc changed since that version; sub-agents cannot delete setup-notes/ or system/) | comment (path, body, anchorText?). filePath publishes a local file (image, PDF, ZIP, text; up to 50 MiB) from your own workspace. localMirrorDir / localPath (Orchestrator only) are a read-only copy for viewing images or PDFs with your own file tools: never edit them, always write through SpaceDoc. Sub-agents read shared docs with SpaceDoc(read).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'edit', 'delete', 'comment'] },
        path: { type: 'string' },
        prefix: { type: 'string' },
        offsetLine: { type: 'integer', description: '1-based start line for segmented text reads.' },
        offsetByte: { type: 'integer', description: '0-based UTF-8 byte offset within offsetLine when continuing an oversized line.' },
        limitLines: { type: 'integer', description: 'Max lines to return for segmented text reads.' },
        content: { type: 'string' },
        contentBase64: { type: 'string' },
        filePath: { type: 'string', description: 'Absolute path of a local file to publish (write only; inside your workspace).' },
        mime: { type: 'string', description: 'Inferred from the extension when omitted.' },
        expectedVersion: { type: 'integer', description: 'write: required to replace an existing doc. delete: optional version check.' },
        baseVersion: { type: 'integer' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        body: { type: 'string' },
        anchorText: { type: 'string' },
      },
      required: ['action'],
    },
  },
  StartTaskSwarm: {
    description: 'Mount a nested Swarm team on this conversation (no restart) for one task whose members must discuss with each other while they work, e.g. settle a shared interface or check each other\'s unfinished work. Independent pieces, however many, go to separate task-agents with SpawnAgent instead. Returns your coordinator instructions; the Swarm tools then work right away.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        mode: { type: 'string', enum: ['swarm', 'teamwork'], description: 'swarm (default): add members right away. teamwork: no work starts until the person approves a blueprint; only when they asked for /teamwork or to approve the plan first.' },
        objective: { type: 'string' },
        title: { type: 'string' },
        repoId: { type: 'string' },
        targetBranch: { type: 'string' },
        reason: { type: 'string', description: 'One line on what the members need to discuss with each other.' },
      },
      required: ['objective'],
    },
  },
  swarm: {
    description: 'Nested Swarm management, only after StartTaskSwarm mounted one. action: status | add | kill | plan | approve_plan | grant | complete | title | models | model | channel. There is no sync / land: members commit with GitCommit only within the person\'s delivery ceiling, and you integrate their branches with GitMergePreview / GitMerge (under keep-changes the person reviews, commits and merges in the 变更 / 工作树 tabs). kill never forces. approve_plan / grant: only in the turn where the person just confirmed in chat (grant also releases a paused task agent\'s request: name=<handle>, request=<id>).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'add', 'kill', 'plan', 'approve_plan', 'grant', 'complete', 'title', 'models', 'model', 'channel'] },
        swarmId: { type: 'string', description: 'Which nested Swarm, when you coordinate several at once (from StartTaskSwarm). Optional with one.' },
        request: { type: 'string' },
        name: { type: 'string' },
        cli: { type: 'string' },
        brief: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        readOnly: { type: 'boolean' },
        workspace: { type: 'string', enum: ['worktree', 'inherit'] },
        inheritFrom: { type: 'string' },
        policy: { type: 'string', enum: ['read-only', 'workspace-write', 'full-auto'], description: 'add: lower this member below the Swarm ceiling; read-only requires readOnly=true.' },
        channels: { type: 'array', items: { type: 'string' } },
        message: { type: 'string' },
        summary: { type: 'string' },
        threads: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' }, members: { type: 'array', items: { type: 'string' } } }, required: ['title'] },
        },
        inScope: { type: 'array', items: { type: 'string' } },
        outOfScope: { type: 'array', items: { type: 'string' } },
        acceptanceChecks: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
    },
  },
  post_message: {
    description: 'Post to the nested Swarm board. @name wakes that member, #12 cites post 12.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' }, channel: { type: 'string' }, replyTo: { type: 'integer' },
        swarmId: { type: 'string', description: 'Which nested Swarm, when you coordinate several at once (from StartTaskSwarm). Optional with one.' },
        steer: { type: 'boolean', description: 'Coordinator only: also inject this post into the running turn of each @mentioned member (result.steered); idle or non-steerable members get it as a normal wake (result.queued); result.steerUnknown lists members that may already have it and are not woken again.' },
      },
      required: ['text'],
    },
  },
  read_board: {
    description: 'Read nested Swarm board history: channel ("*" for all), since, seqs, limit.',
    inputSchema: {
      type: 'object',
      properties: { swarmId: { type: 'string' }, channel: { type: 'string' }, since: { type: 'integer' }, seqs: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer' } },
    },
  },
  board_wait: {
    description: 'Wait at no cost until a nested Swarm post after `since` concerns you.',
    inputSchema: {
      type: 'object',
      properties: { swarmId: { type: 'string' }, since: { type: 'integer' }, channel: { type: 'string' }, mentions_only: { type: 'boolean' }, timeoutMs: { type: 'integer' } },
      required: ['since'],
    },
  },
  GitCommit: GIT_DELIVERY_TOOL_DEFS.GitCommit,
  GitPush: GIT_DELIVERY_TOOL_DEFS.GitPush,
  GitMergePreview: GIT_DELIVERY_TOOL_DEFS.GitMergePreview,
  GitMerge: GIT_DELIVERY_TOOL_DEFS.GitMerge,
  GitCleanup: GIT_DELIVERY_TOOL_DEFS.GitCleanup,
};

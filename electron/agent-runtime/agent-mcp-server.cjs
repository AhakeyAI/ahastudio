#!/usr/bin/env node
'use strict';

// The one AhaStudio agent MCP server over stdio (U2, docs/workstream-swarm-unification.md). It holds
// no state: every tool call is forwarded to the host's loopback control-plane endpoint with this
// caller's own token, and the host decides what the caller may do. One process serves either plane:
// `AHA_AGENT_URL` / `AHA_AGENT_TOKEN` / `AHA_AGENT_PLANE` (`swarm` | `workstream`); the older
// `AHA_SWARM_URL` / `AHA_SWARM_TOKEN` and `AHA_WS_URL` / `AHA_WS_TOKEN` pairs still select their plane.

const http = require('node:http');

const SERVER_INFO = { name: 'aha-agent', version: '1.0.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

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

const FIELDS_SCHEMA = { type: 'object', description: 'Structured fields (string | number | boolean | null), e.g. priority, severity, dedupeKey.' };
const STATUS_SCHEMA = { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done', 'canceled'] };

/** Workstream plane (Orchestrators, sub-agents, the person): names must equal WORKSTREAM_TOOL_NAMES. */
const WORKSTREAM_TOOL_DEFS = {
  CreateTask: {
    description: 'Create a Workstream task (TASK-N). Listeners may only file new proposals or alerts.',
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
    description: 'Read one task with its notes, fields, links and landing gate.',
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
    description: 'Start a standalone task agent (or a read-only listener) with a brief. Returns immediately; the agent reports back with SendMessage when done or blocked. Writable code agents get their own Git worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Unique lowercase @handle.' },
        brief: { type: 'string' },
        taskId: { type: 'string' },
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
      },
      required: ['handle', 'brief'],
    },
  },
  ListAgents: {
    description: 'List the Workstream agents with their status, waitingOn, turnCount, pending permission requests and unknown-outcome flags.',
    inputSchema: { type: 'object', properties: { includeArchived: { type: 'boolean' } } },
  },
  ReadAgentTranscript: {
    description: 'Read a sub-agent\'s recent turns (prompts, commands, tool calls, file changes, replies) to see what it did or where it is stuck, without messaging it. Pages by turn within a 24 KiB budget. Omit turnOffset for the latest turns: the page always ends with the newest turn, and hasOlder / prevTurnOffset page backwards. With turnOffset it reads forward from that turn; follow hasMore / nextTurnOffset. Works after a restart from the saved transcript.',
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
    description: 'After a crash or a lost delivery, measure an agent\'s worktree diff and timeline and get a one-time ackToken bound to that snapshot. Never for the orchestrator itself.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Agent id or @handle.' } }, required: ['sessionId'] },
  },
  SendMessage: {
    description: 'Message an agent (returns immediately). Task agents and listeners may only message the orchestrator. While an agent\'s last outcome is unknown, pass acknowledgeUnknownOutcome=<ackToken> from InspectAgentOutcome.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Agent id or @handle (use "orchestrator" to report back).' },
        message: { type: 'string' },
        taskId: { type: 'string', description: 'Orchestrator only: hand this idle agent another open task (binds it and moves todo to in_progress).' },
        acknowledgeUnknownOutcome: { type: 'string' },
        steer: { type: 'boolean', description: 'Orchestrator only: inject the message into the target sub-agent\'s running turn without interrupting it (returns delivered="steered"). If the agent is idle it starts normally; if its CLI cannot take a live steer right now the message is queued for its next turn (steerFallbackReason). delivered="steer_unknown" means it may already have arrived and was not re-sent; check with ReadAgentTranscript.' },
      },
      required: ['sessionId', 'message'],
    },
  },
  InterruptAgent: {
    description: 'Soft-interrupt the running turn of a sub-agent (drops its queued messages). Its conversation, worktree and credentials stay; it falls back to idle so you can redirect it with SendMessage right away. A no-op when it is idle.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Agent id or @handle.' } }, required: ['sessionId'] },
  },
  HandoffAgent: {
    description: 'Hand an idle sub-agent over to another installed CLI on the same worktree and branch (e.g. its CLI hit a usage limit, keeps stalling, or lacks a capability). Uncommitted changes, task, handle and timeline are kept; the host stops the old process, waits for its OS exit, and starts the new CLI in a fresh conversation with a handoff brief (task, git status / diff --stat, last 3 turns, reason, queued messages). Interrupt a running agent first.',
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
    description: 'Queue 1-4 decision questions for the person and return immediately (non-blocking). Keep working; the answer arrives as a high-priority wake.',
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
  WithdrawAskUser: {
    description: 'List or withdraw your pending AskUser cards. Omit askIds to list what is still pending (read-only); pass askIds to withdraw cards that are no longer needed (you found the answer, or the plan changed). Cards the person already answered or skipped are never changed and report not_found.',
    inputSchema: {
      type: 'object',
      properties: { askIds: { type: 'array', items: { type: 'string' } } },
    },
  },
  SpaceDoc: {
    description: 'Shared File Space. action: list (prefix?; Orchestrator: also localMirrorDir) | read (path, offsetLine?, offsetByte?, limitLines?; reads over 24 KiB return head/tail preview, totalLines and pagination guidance; Orchestrator: also localPath) | write (path, exactly one of content / contentBase64 / filePath, mime?, expectedVersion required when the doc exists) | edit (path, oldText, newText, baseVersion?) | comment (path, body, anchorText?). filePath publishes a local file (image, PDF, ZIP, text; up to 50 MiB) from your own workspace. localMirrorDir / localPath (Orchestrator only) are a read-only copy for viewing images or PDFs with your own file tools: never edit them, always write through SpaceDoc. Sub-agents read shared docs with SpaceDoc(read).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'edit', 'comment'] },
        path: { type: 'string' },
        prefix: { type: 'string' },
        offsetLine: { type: 'integer', description: '1-based start line for segmented text reads.' },
        offsetByte: { type: 'integer', description: '0-based UTF-8 byte offset within offsetLine when continuing an oversized line.' },
        limitLines: { type: 'integer', description: 'Max lines to return for segmented text reads.' },
        content: { type: 'string' },
        contentBase64: { type: 'string' },
        filePath: { type: 'string', description: 'Absolute path of a local file to publish (write only; inside your workspace).' },
        mime: { type: 'string', description: 'Inferred from the extension when omitted.' },
        expectedVersion: { type: 'integer' },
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
    description: 'Mount a nested Swarm team on this conversation for one complex task (no restart). Returns your coordinator instructions; the Swarm tools then work right away.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        mode: { type: 'string', enum: ['swarm', 'teamwork'] },
        objective: { type: 'string' },
        title: { type: 'string' },
        repoId: { type: 'string' },
        targetBranch: { type: 'string' },
        reason: { type: 'string', description: 'One line on why this needs a team.' },
      },
      required: ['objective'],
    },
  },
  swarm: {
    description: 'Nested Swarm management. action: status | add | kill | plan | approve_plan | grant | title | models | model | channel. There is no sync / land: the work of members stays in their own worktrees and the person reviews, commits and merges it in the 变更 / 工作树 tabs. approve_plan / grant: only in the turn where the person just confirmed in chat (grant also releases a paused task agent\'s request: name=<handle>, request=<id>).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'add', 'kill', 'plan', 'approve_plan', 'grant', 'title', 'models', 'model', 'channel'] },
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
        force: { type: 'boolean' },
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
        steer: { type: 'boolean', description: 'Coordinator only: also inject this post into the running turn of each @mentioned member (result.steered); idle or non-steerable members get it as a normal wake (result.queued); result.steerUnknown lists members that may already have it and are not woken again.' },
      },
      required: ['text'],
    },
  },
  read_board: {
    description: 'Read nested Swarm board history: channel ("*" for all), since, seqs, limit.',
    inputSchema: {
      type: 'object',
      properties: { channel: { type: 'string' }, since: { type: 'integer' }, seqs: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer' } },
    },
  },
  board_wait: {
    description: 'Wait at no cost until a nested Swarm post after `since` concerns you.',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'integer' }, channel: { type: 'string' }, mentions_only: { type: 'boolean' }, timeoutMs: { type: 'integer' } },
      required: ['since'],
    },
  },
};

/** Swarm plane (members, coordinators, lobby conversations). */
const SWARM_TOOL_DEFS = {
  start_swarm: {
    description: 'Start a Swarm team for this conversation (you become its coordinator). Only for work worth a team: one isolated writer + verifier, several parallel parts, or a large/unclear goal (mode "teamwork" scopes a blueprint first). Do small changes yourself instead.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['swarm', 'teamwork'] },
        objective: { type: 'string' },
        title: { type: 'string' },
        reason: { type: 'string', description: 'One line on why this needs a team and of what size.' },
      },
      required: ['mode', 'objective'],
    },
  },
  swarm: {
    description: 'Team and workspace management. action: status | add | kill | plan | approve_plan | grant (coordinator), status (members). approve_plan / grant: only in the turn where the person just confirmed in chat. add: name, cli, brief, model?, effort?, readOnly?, workspace? ("worktree"|"inherit"), inheritFrom?, channels?. kill: name, force?. plan: summary, threads [{ title, members }], inScope?, outOfScope?, acceptanceChecks? — in /teamwork this is the blueprint the person must approve before any add. There is no sync/land/verify/publish: members leave changes uncommitted in their worktrees and the person reviews and merges them.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'add', 'kill', 'plan', 'approve_plan', 'grant', 'title', 'models', 'model', 'channel'] },
        request: { type: 'string', description: 'grant: the request id from a [permission] board notice.' },
        name: { type: 'string' },
        cli: { type: 'string', description: 'codex | claude | antigravity | grok' },
        brief: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        readOnly: { type: 'boolean' },
        workspace: { type: 'string', enum: ['worktree', 'inherit'] },
        inheritFrom: { type: 'string' },
        policy: { type: 'string', enum: ['workspace-write', 'full-auto'], description: 'add: lower this writer below the Swarm ceiling (the coordinator conversation\'s tier); never above it.' },
        channels: { type: 'array', items: { type: 'string' } },
        force: { type: 'boolean' },
        summary: { type: 'string', description: 'plan: one-paragraph goal and approach.' },
        threads: {
          type: 'array',
          description: 'plan: work groups by deliverable, each naming the members that own it.',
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
    description: 'Post to the shared board. @name wakes that teammate, @coordinator wakes the coordinator, @#channel wakes its subscribers, #12 cites post 12. Start with [done] when a piece of work is finished.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        channel: { type: 'string', description: 'Default "main".' },
        replyTo: { type: 'integer' },
        steer: { type: 'boolean', description: 'Coordinator only: also inject this post into the running turn of each @mentioned member without interrupting it (result.steered); idle or non-steerable members get it as a normal wake (result.queued); result.steerUnknown lists members that may already have it and are not woken again.' },
      },
      required: ['text'],
    },
  },
  read_board: {
    description: 'Read board history visible to you: channel ("*" for all), since (seq cursor), seqs, limit.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        since: { type: 'integer' },
        seqs: { type: 'array', items: { type: 'integer' } },
        limit: { type: 'integer' },
      },
    },
  },
  board_wait: {
    description: 'Wait at no cost until a board post after `since` concerns you (mentions_only defaults to true).',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'integer' },
        channel: { type: 'string' },
        mentions_only: { type: 'boolean' },
        timeoutMs: { type: 'integer' },
      },
      required: ['since'],
    },
  },
};

const PLANE_TOOL_DEFS = { workstream: WORKSTREAM_TOOL_DEFS, swarm: SWARM_TOOL_DEFS };

function toolsFor(context, plane = 'workstream') {
  const defs = PLANE_TOOL_DEFS[plane] || {};
  const names = Array.isArray(context && context.tools) ? context.tools : [];
  return names.filter((name) => Object.prototype.hasOwnProperty.call(defs, name)).map((name) => {
    return { name, description: defs[name].description, inputSchema: defs[name].inputSchema };
  });
}

/** The host endpoint, token and plane this process speaks for (null when not configured). */
function endpoint(env = process.env, preferPlane = null) {
  const pick = (url, token, plane) => {
    const cleanUrl = (url || '').replace(/\/+$/, '');
    return cleanUrl && token ? { url: cleanUrl, token, plane } : null;
  };
  const plane = env.AHA_AGENT_PLANE === 'swarm' ? 'swarm' : 'workstream';
  const ws = () => pick(env.AHA_WS_URL, env.AHA_WS_TOKEN, 'workstream');
  const swarm = () => pick(env.AHA_SWARM_URL, env.AHA_SWARM_TOKEN, 'swarm');
  return pick(env.AHA_AGENT_URL, env.AHA_AGENT_TOKEN, preferPlane || plane)
    || (preferPlane === 'swarm' ? swarm() || ws() : ws() || swarm());
}

/** POSTs one call to the host; `signal` aborts it when the client cancels the request. */
function callHost(target, tool, args, signal) {
  if (!target) return Promise.resolve({ ok: false, code: 'not_configured', error: 'AHA_AGENT_URL / AHA_AGENT_TOKEN are not set.' });
  const body = JSON.stringify(args && typeof args === 'object' ? args : {});
  const url = new URL(`${target.url}/${encodeURIComponent(tool)}`);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: `Bearer ${target.token}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve({ ok: false, code: 'bad_response', error: `AhaStudio host returned HTTP ${res.statusCode}` });
        }
      });
      res.on('error', (error) => resolve({ ok: false, code: 'aborted', error: error.message }));
    });
    req.on('error', (error) => {
      resolve(signal && signal.aborted
        ? { ok: false, code: 'aborted', error: 'Request cancelled.' }
        : { ok: false, code: 'unreachable', error: `AhaStudio host unreachable: ${error.message}` });
    });
    req.end(body);
  });
}

function encodeFrame(message, framing) {
  const json = JSON.stringify(message);
  return framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : `${json}\n`;
}

/** Splits stdin into newline-delimited or Content-Length framed JSON-RPC messages. */
function extractFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a)) offset += 1;
    if (offset >= buffer.length) break;
    const peek = buffer.subarray(offset, offset + 32).toString('ascii');
    if (/^content-/i.test(peek)) {
      const headerEnd = buffer.indexOf('\r\n\r\n', offset);
      if (headerEnd === -1) break;
      const match = /content-length\s*:\s*(\d+)/i.exec(buffer.subarray(offset, headerEnd).toString('ascii'));
      if (!match) { offset = headerEnd + 4; continue; }
      const start = headerEnd + 4;
      const length = Number(match[1]);
      if (buffer.length < start + length) break;
      frames.push({ framing: 'content-length', raw: buffer.subarray(start, start + length).toString('utf8') });
      offset = start + length;
      continue;
    }
    const newline = buffer.indexOf(0x0a, offset);
    if (newline === -1) break;
    const line = buffer.subarray(offset, newline).toString('utf8').trim();
    offset = newline + 1;
    if (line) frames.push({ framing: 'newline', raw: line });
  }
  return { frames, remainder: buffer.subarray(offset) };
}

/**
 * A Workstream tool error keeps the host's code and data (e.g. the diff/timeline of
 * `outcome_unknown_requires_ack`); Swarm tools answer with the plain message.
 */
function errorText(res, plane = 'workstream') {
  if (plane === 'swarm') return `Error: ${(res && res.error) || 'unknown error'}`;
  const payload = { ok: false, code: (res && res.code) || 'error', error: (res && res.error) || 'unknown error' };
  if (res && res.data) payload.data = res.data;
  return JSON.stringify(payload, null, 2);
}

function runAgentMcpServer(options = {}) {
  const target = options.endpoint || endpoint(process.env, options.plane || null);
  const plane = (target && target.plane) || options.plane || 'workstream';
  const defs = PLANE_TOOL_DEFS[plane] || {};
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const inFlight = new Map();
  let buffer = Buffer.alloc(0);
  let pending = 0;
  let ended = false;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const maybeFinish = () => { if (ended && pending === 0) finish(); };
  const write = (message, framing) => {
    try { output.write(encodeFrame(message, framing)); } catch { /* host went away */ }
  };

  const handle = async (msg, framing) => {
    if (!msg || typeof msg !== 'object') return;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (msg.id === undefined) {
      if (method === 'notifications/cancelled') inFlight.get(params.requestId)?.abort();
      return;
    }
    const controller = new AbortController();
    inFlight.set(msg.id, controller);
    try {
      if (method === 'initialize') {
        write({ jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
        } }, framing);
      } else if (method === 'ping') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} }, framing);
      } else if (method === 'tools/list') {
        const res = await callHost(target, '_context', {}, controller.signal);
        write({ jsonrpc: '2.0', id: msg.id, result: { tools: res && res.ok ? toolsFor(res.result, plane) : [] } }, framing);
      } else if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const res = name && Object.prototype.hasOwnProperty.call(defs, name)
          ? await callHost(target, name, params.arguments, controller.signal)
          : { ok: false, code: 'not_found', error: plane === 'swarm' ? `Unknown Swarm tool: ${name}` : `Unknown tool: ${name}` };
        const text = res && res.ok ? JSON.stringify(res.result, null, 2) : errorText(res, plane);
        write({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: !(res && res.ok) } }, framing);
        // A mounted Swarm adds the Swarm tools to tools/list; clients that ignore this still reach
        // them through tools/call, which the host accepts once the Swarm is bound.
        if (name === 'StartTaskSwarm' && res && res.ok) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, framing);
      } else {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } }, framing);
      }
    } catch (error) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }, framing);
    } finally {
      inFlight.delete(msg.id);
    }
  };

  const processFrame = (frame) => {
    let parsed;
    try {
      parsed = JSON.parse(frame.raw);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, frame.framing);
      return;
    }
    pending += 1;
    Promise.resolve(handle(parsed, frame.framing)).finally(() => { pending -= 1; maybeFinish(); });
  };

  input.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    const extracted = extractFrames(buffer);
    buffer = extracted.remainder;
    for (const frame of extracted.frames) processFrame(frame);
  });
  input.on('end', () => {
    const trailing = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (trailing.startsWith('{')) processFrame({ framing: 'newline', raw: trailing });
    ended = true;
    maybeFinish();
  });
  input.on('close', () => {
    ended = true;
    for (const controller of inFlight.values()) controller.abort();
    maybeFinish();
  });
  if (typeof input.resume === 'function') input.resume();
  return done;
}

if (require.main === module) {
  runAgentMcpServer().catch(() => { process.exitCode = 1; });
}

module.exports = { runAgentMcpServer, endpoint, extractFrames, encodeFrame, toolsFor, PLANE_TOOL_DEFS, WORKSTREAM_TOOL_DEFS, SWARM_TOOL_DEFS };

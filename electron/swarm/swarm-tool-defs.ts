import type { AgentToolDef } from '../agent-runtime/tool-defs.js';
import { GIT_DELIVERY_TOOL_DEFS } from '../agent-runtime/git-delivery-tools.js';

export const REMOTE_DEVICE_ID = { type: 'string', description: 'For add, use a deviceId from status.remoteDevices.devices with the required CLI and a free slot.' };

/** Swarm MCP tools (members, coordinators, lobby conversations). */
export const SWARM_TOOL_DEFS: Record<string, AgentToolDef> = {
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
    description: 'Team and workspace management. action: status | add | kill | plan | approve_plan | grant | complete (coordinator), status (members). approve_plan / grant: only in the turn where the person just confirmed in chat. add: name, cli, brief, model?, effort?, readOnly?, workspace? ("worktree"|"inherit"|"integration": a temporary writer that resolves a conflicted GitMerge in the integration worktree), inheritFrom?, channels?. kill: name (never forced; a dirty or unproven worktree is kept for the person). plan: summary, threads [{ title, members }], inScope?, outOfScope?, acceptanceChecks? — in /teamwork this is the blueprint the person must approve before any add. There is no sync/land/verify/publish_to_main: delivery goes only through GitCommit / GitPush / GitMergePreview / GitMerge / GitCleanup, within the person\'s delivery ceiling (keep-changes by default for older Swarms).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'add', 'kill', 'plan', 'approve_plan', 'grant', 'complete', 'title', 'models', 'model', 'channel'] },
        request: { type: 'string', description: 'grant: the request id from a [permission] board notice.' },
        name: { type: 'string' },
        cli: { type: 'string', description: 'codex | claude | antigravity | grok. Required for add unless the person chose a CLI for Swarm members.' },
        remoteDeviceId: REMOTE_DEVICE_ID,
        brief: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        readOnly: { type: 'boolean' },
        workspace: { type: 'string', enum: ['worktree', 'inherit', 'integration'] },
        inheritFrom: { type: 'string' },
        policy: { type: 'string', enum: ['workspace-write', 'full-auto'], description: 'add: lower this writer below the Swarm ceiling (the coordinator conversation\'s tier); never above it.' },
        channels: { type: 'array', items: { type: 'string' } },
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
  ...GIT_DELIVERY_TOOL_DEFS,
};

// What a widget's frame posts, as the conversation takes it, and the order its state is posted back in.
// Adapted from Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi,
// apps/roam/plugins/html-widgets/{bridge-message.ts,widget-frame.tsx}). Copyright (c) 2026 Earendil Inc. — MIT License.
// See THIRD_PARTY_NOTICES.md.
//
// The frame's text is untrusted: every field is checked here, and nothing else in the renderer reads `event.data`.

import type { WidgetStateSnapshot } from '../types';

export const WIDGET_CHANNEL = 'aha-widget';
const ERROR_MAX = 2_000;
const SEND_MAX = 64 * 1024;
const PRESENCE_MAX = 4 * 1024;
const RUN_VALUE_MAX = 1024 * 1024;
const OPS_MAX = 10_000;
const ID_MAX = 64;
const DOC_PATH_MAX = 512;

export type WidgetMessage =
  | { kind: 'ready' }
  | { kind: 'size'; height: number }
  | { kind: 'error'; source: 'console' | 'blocked' | 'uncaught'; text: string }
  | { kind: 'answer'; id: string; ok: true; json?: string }
  | { kind: 'answer'; id: string; ok: false; error: string }
  | { kind: 'change'; id: string; ops: unknown[]; revision: number }
  | { kind: 'send' | 'fill'; id: string; json: string; revision: number }
  | { kind: 'presence-set'; json: string }
  | { kind: 'workspace'; id: string; watch: boolean }
  | { kind: 'workspace-doc'; id: string; path: string };

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= ID_MAX;
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** A message as the bridge in the frame sends it, or null for anything else. */
export function widgetMessage(data: unknown): WidgetMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.channel !== WIDGET_CHANNEL) return null;
  switch (message.kind) {
    case 'ready': return { kind: 'ready' };
    case 'size':
      return typeof message.height === 'number' && Number.isFinite(message.height) && message.height > 0
        ? { kind: 'size', height: Math.min(100_000, Math.ceil(message.height)) }
        : null;
    case 'error':
      if (typeof message.text !== 'string' || !message.text) return null;
      return {
        kind: 'error',
        source: message.source === 'console' || message.source === 'blocked' ? message.source : 'uncaught',
        text: message.text.slice(0, ERROR_MAX),
      };
    case 'answer': {
      const { id, ok, json, error } = message;
      if (!isId(id) || typeof ok !== 'boolean') return null;
      if (!ok) return { kind: 'answer', id, ok, error: typeof error === 'string' ? error.slice(0, ERROR_MAX) : '' };
      if (json === undefined) return { kind: 'answer', id, ok };
      if (typeof json !== 'string') return null;
      if (json.length > RUN_VALUE_MAX) {
        return { kind: 'answer', id, ok: false, error: `the value is ${json.length} characters of JSON; at most ${RUN_VALUE_MAX}` };
      }
      return { kind: 'answer', id, ok, json };
    }
    case 'change':
      return isId(message.id) && isRevision(message.revision) && Array.isArray(message.ops) && message.ops.length > 0 && message.ops.length <= OPS_MAX
        ? { kind: 'change', id: message.id, ops: message.ops, revision: message.revision }
        : null;
    case 'send':
    case 'fill':
      return isId(message.id) && isRevision(message.revision) && typeof message.json === 'string' && message.json.length <= SEND_MAX && isJson(message.json)
        ? { kind: message.kind, id: message.id, json: message.json, revision: message.revision }
        : null;
    case 'presence-set':
      return typeof message.json === 'string' && message.json.length <= PRESENCE_MAX && isJson(message.json)
        ? { kind: 'presence-set', json: message.json }
        : null;
    case 'workspace':
      return isId(message.id) && typeof message.watch === 'boolean' ? { kind: 'workspace', id: message.id, watch: message.watch } : null;
    case 'workspace-doc':
      return isId(message.id) && typeof message.path === 'string' && message.path.length <= DOC_PATH_MAX
        ? { kind: 'workspace-doc', id: message.id, path: message.path }
        : null;
    default: return null;
  }
}

/**
 * When a loaded frame may see a pushed state. The host announces the state that holds a change before that change's
 * answer; a frame shown it early would draw the change twice (once from the state, once from its own copy on top). So a
 * state waits for the frame's changes sent before it came, and changes sent later don't hold it.
 */
export class StateFlight {
  private sent = 0;
  private answered = 0;
  private readonly early = new Set<number>();
  private held: { value: WidgetStateSnapshot; until: number }[] = [];

  constructor(private readonly post: (value: WidgetStateSnapshot) => void) {}

  push(value: WidgetStateSnapshot): void {
    if (this.answered >= this.sent) {
      this.held = [];
      this.post(value);
    } else if (this.held.at(-1)?.until === this.sent) this.held[this.held.length - 1] = { value, until: this.sent };
    else this.held.push({ value, until: this.sent });
  }

  /** The number of a change now on its way to the host. */
  begin(): number {
    this.sent += 1;
    return this.sent;
  }

  /** That change was answered (and the frame told); the newest state it released goes. */
  end(change: number): void {
    this.early.add(change);
    while (this.early.delete(this.answered + 1)) this.answered += 1;
    let released = -1;
    this.held.forEach((one, index) => { if (one.until <= this.answered) released = index; });
    if (released < 0) return;
    const { value } = this.held[released]!;
    this.held.splice(0, released + 1);
    this.post(value);
  }
}

/** The value a widget sends, as the person reads it before agreeing and as the agent then gets it. */
export function widgetValueText(json: string): string {
  const value: unknown = JSON.parse(json);
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** The conversation message for a value the person agreed to send. The head keeps it from reading as a command. */
export function widgetSendText(widget: { name: string; version: number }, json: string): string {
  const value: unknown = JSON.parse(json);
  const head = `[组件「${widget.name}」第 ${widget.version} 版发来]`;
  return typeof value === 'string' ? `${head}\n\n${value}` : `${head}\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

const SENT_HEAD = /^\[组件「(.+)」第 (\d+) 版发来\]\n\n/;
const SENT_JSON = /^```json\n([\s\S]*)\n```$/;

/** A message `widgetSendText` wrote, taken apart again for display; null for any other message. */
export function parseWidgetSend(text: string): { name: string; version: number; json: string } | null {
  const head = SENT_HEAD.exec(text);
  if (!head) return null;
  const body = text.slice(head[0].length);
  const json = SENT_JSON.exec(body)?.[1];
  return { name: head[1]!, version: Number(head[2]), json: json !== undefined && isJson(json) ? json : JSON.stringify(body) };
}

const FIELDS_MAX = 24;
const FIELD_NAME_MAX = 40;

function fieldText(value: unknown): string | null {
  if (value === null || value === '') return '空';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  return null;
}

/** A flat object as the lines a person reads it in; null when its shape needs the JSON itself. */
export function widgetValueFields(json: string): { name: string; text: string }[] | null {
  const value: unknown = JSON.parse(json);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || entries.length > FIELDS_MAX) return null;
  const fields: { name: string; text: string }[] = [];
  for (const [name, one] of entries) {
    const parts = Array.isArray(one) && one.length ? one.map(fieldText) : [fieldText(one)];
    if (!name.trim() || name.length > FIELD_NAME_MAX || parts.includes(null)) return null;
    fields.push({ name, text: parts.join('、') });
  }
  return fields;
}

/** How a message names a widget, so the agent can look it up by id. */
export const widgetMention = (widget: { id: string; name: string }): string => `组件「${widget.name}」(widget:${widget.id})`;

/** A message without the ids of the widgets it names, for display. */
export const withoutWidgetIds = (text: string): string => text.replace(/(组件「[^\n」]+」)\(widget:w[0-9a-f]{12}\)/g, '$1');

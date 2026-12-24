// What the person was doing in the Shared File Space tab of each Workstream. The tab unmounts whenever
// another right-panel view opens, so the selection, unsent comment drafts and folding live here.

import type { StorageLike } from './workstream-panel-model';

export interface DocCommentDraft {
  body: string;
  anchor: string;
}

export type DocsSortMode = 'tree' | 'recent';
export type DocsViewMode = 'render' | 'raw' | 'diff';

export interface DocsViewState {
  /** null shows the document list. */
  selectedPath: string | null;
  mode: DocsViewMode;
  commentsOpen: boolean;
  sort: DocsSortMode;
  /** Groups the person (or a selection inside them) opened or closed; others keep their default. */
  collapsed: Readonly<Record<string, boolean>>;
  /** Keyed by lower-cased document path: a draft only ever belongs to the document it was typed on. */
  drafts: Readonly<Record<string, DocCommentDraft>>;
}

const INITIAL: DocsViewState = { selectedPath: null, mode: 'render', commentsOpen: false, sort: 'tree', collapsed: {}, drafts: {} };
const EMPTY_DRAFT: DocCommentDraft = { body: '', anchor: '' };

const states = new Map<string, DocsViewState>();
const listeners = new Set<() => void>();

export const docsViewStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  get(workstreamId: string): DocsViewState {
    return states.get(workstreamId) ?? INITIAL;
  },
  update(workstreamId: string, patch: Partial<DocsViewState>): void {
    states.set(workstreamId, { ...docsViewStore.get(workstreamId), ...patch });
    for (const listener of listeners) listener();
  },
  setCollapsed(workstreamId: string, key: string, collapsed: boolean): void {
    docsViewStore.update(workstreamId, { collapsed: { ...docsViewStore.get(workstreamId).collapsed, [key]: collapsed } });
  },
};

export function docDraft(state: DocsViewState, path: string): DocCommentDraft {
  return state.drafts[path.toLowerCase()] ?? EMPTY_DRAFT;
}

export function setDocDraft(workstreamId: string, path: string, draft: DocCommentDraft): void {
  const drafts = { ...docsViewStore.get(workstreamId).drafts };
  if (draft.body || draft.anchor) drafts[path.toLowerCase()] = draft;
  else delete drafts[path.toLowerCase()];
  docsViewStore.update(workstreamId, { drafts });
}

/** Clears a submitted draft, unless the person typed on while it was being saved. */
export function clearSubmittedDraft(workstreamId: string, path: string, submitted: DocCommentDraft): void {
  const current = docDraft(docsViewStore.get(workstreamId), path);
  if (current.body === submitted.body && current.anchor === submitted.anchor) setDocDraft(workstreamId, path, EMPTY_DRAFT);
}

// Comments already handed to the Orchestrator -------------------------------------------------------

export const SENT_COMMENTS_STORAGE_KEY = 'aha.workstream.sentDocComments.v1';
const MAX_SENT_COMMENTS = 2_000;

export function loadSentCommentIds(storage: StorageLike | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(SENT_COMMENTS_STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Keeps the newest ids; a full or blocked storage only costs the mark after a restart. */
export function mergeSentCommentIds(storage: StorageLike | null | undefined, current: ReadonlySet<string>, added: readonly string[]): Set<string> {
  // Re-read first: another window may have marked comments since this one loaded.
  const merged = new Set([...loadSentCommentIds(storage), ...current]);
  for (const id of added) {
    merged.delete(id);
    merged.add(id);
  }
  const ids = [...merged].slice(-MAX_SENT_COMMENTS);
  try {
    storage?.setItem(SENT_COMMENTS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // The in-memory set still applies for this run.
  }
  return new Set(ids);
}

const browserStorage = (): StorageLike | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
};

let sentIds: ReadonlySet<string> | null = null;

export const sentCommentStore = {
  subscribe: docsViewStore.subscribe,
  get(): ReadonlySet<string> {
    return (sentIds ??= new Set(loadSentCommentIds(browserStorage())));
  },
  mark(ids: readonly string[]): void {
    if (ids.length === 0) return;
    sentIds = mergeSentCommentIds(browserStorage(), sentCommentStore.get(), ids);
    for (const listener of listeners) listener();
  },
};

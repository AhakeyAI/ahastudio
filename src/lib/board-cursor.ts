import type { OrchestrationExposedMessage, OrchestrationMessageRecord } from '../types';

/** A run's board as read through `boardSince` pages, oldest first. */
export interface BoardCursor {
  runId: string | null;
  headSeq: number;
  posts: readonly OrchestrationMessageRecord[];
}

export const EMPTY_BOARD_CURSOR: BoardCursor = { runId: null, headSeq: 0, posts: [] };
export const BOARD_CURSOR_PAGE = 500;
export const MAX_BOARD_CURSOR_POSTS = 2_000;

function toRecord(post: OrchestrationExposedMessage): OrchestrationMessageRecord {
  const { followUp: _followUp, ...rest } = post as OrchestrationExposedMessage & { followUp?: unknown };
  return { ...rest, seq: post.boardSeq ?? 0, read: true };
}

/**
 * Appends a page. A head behind the cursor means the board was reset, so the cursor starts over.
 * Posts already held keep their object identity, so memoized views do not re-render them.
 */
export function applyBoardPage(
  cursor: BoardCursor,
  runId: string,
  page: { headSeq: number; posts: readonly OrchestrationExposedMessage[] },
): BoardCursor {
  const base = cursor.runId === runId && page.headSeq >= cursor.headSeq ? cursor : { ...EMPTY_BOARD_CURSOR, runId };
  const known = new Set(base.posts.map((post) => post.boardSeq));
  const fresh = page.posts.filter((post) => typeof post.boardSeq === 'number' && !known.has(post.boardSeq)).map(toRecord);
  if (!fresh.length && base.headSeq === page.headSeq && base === cursor) return cursor;
  const posts = fresh.length
    ? [...base.posts, ...fresh].sort((a, b) => (a.boardSeq ?? 0) - (b.boardSeq ?? 0)).slice(-MAX_BOARD_CURSOR_POSTS)
    : base.posts;
  return { runId, headSeq: Math.max(page.headSeq, base.headSeq), posts };
}

/** The highest board seq held, which is where the next page starts. */
export function boardCursorTail(cursor: BoardCursor): number {
  return cursor.posts.length ? cursor.posts[cursor.posts.length - 1]!.boardSeq ?? 0 : 0;
}

/**
 * Fills in board posts the global snapshot dropped (it keeps only the newest messages across all
 * runs). Snapshot copies win because they carry live receipts. Returns `messages` unchanged when
 * nothing is missing.
 */
export function backfillBoardMessages(
  messages: readonly OrchestrationMessageRecord[],
  cursor: BoardCursor,
): readonly OrchestrationMessageRecord[] {
  if (!cursor.runId || !cursor.posts.length) return messages;
  const present = new Set<string>();
  for (const msg of messages) if (msg.runId === cursor.runId) present.add(msg.id);
  const missing = cursor.posts.filter((post) => !present.has(post.id));
  return missing.length ? [...missing, ...messages] : messages;
}

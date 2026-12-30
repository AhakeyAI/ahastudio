import type { PullRequestRef } from './code-review-model';

/** The code review page is unmounted while closed; it comes back where the person left it, or where they were sent. */
export const reviewMemory: { selected: PullRequestRef | null; state: 'open' | 'closed' } = { selected: null, state: 'open' };

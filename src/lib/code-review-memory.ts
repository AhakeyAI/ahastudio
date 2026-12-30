import type { PullRequestRef } from './code-review-model';

/** The code review page is unmounted while closed; it comes back where the person left it, or where they were sent. */
export const reviewMemory: {
  kind: 'pulls' | 'issues';
  selected: PullRequestRef | null;
  issue: PullRequestRef | null;
  state: 'open' | 'closed';
} = { kind: 'pulls', selected: null, issue: null, state: 'open' };

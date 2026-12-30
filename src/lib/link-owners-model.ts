import type { AgentSessionInfo, ForgeLinkedPullRequest, ForgeLinkOwner, ForgeLinks, ForgePlace } from '../types';
import { isLinkTo } from './forge-model';
import { isEmptySession } from './new-conversation-model';

/** A conversation or Workstream a pull request can belong to. */
export interface LinkOwner {
  owner: ForgeLinkOwner;
  title: string;
  /** The folder's last segment; empty for a Workstream. */
  folder: string;
  /** The pull request it belongs to now. */
  link: ForgeLinkedPullRequest | null;
  /** Where it works in the pull request's repository; empty when it does not, or while that is unknown. */
  places: ForgePlace[];
}

export interface LinkOwnerInput {
  sessions: readonly AgentSessionInfo[];
  workstreams: readonly { id: string; title: string; status: string }[];
  links: ForgeLinks;
  places: readonly ForgePlace[];
  /** What the sidebar calls the conversation. */
  titleOf: (session: AgentSessionInfo) => string;
}

export function linkOwners({ sessions, workstreams, links, places, titleOf }: LinkOwnerInput): LinkOwner[] {
  const entry = (owner: ForgeLinkOwner, title: string, folder: string): LinkOwner =>
    ({ owner, title, folder, link: links[owner] ?? null, places: places.filter((place) => place.owner === owner) });
  return [
    ...workstreams.filter((ws) => ws.status !== 'archived').map((ws) => entry(`workstream:${ws.id}`, ws.title, '')),
    // An Orchestrator stands for its Workstream, and nobody can find a conversation nothing was said in.
    ...sessions.filter((session) => session.status !== 'closed' && session.sessionRole !== 'orchestrator' && session.sessionRole !== 'member' && !isEmptySession(session))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((session) => entry(`session:${session.id}`, titleOf(session), session.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? session.cwd)),
  ];
}

/** Those that belong to the pull request, and those that could: first the ones working in its repository. */
export function splitLinkOwners(owners: readonly LinkOwner[], repo: string, number: number): { linked: LinkOwner[]; here: LinkOwner[]; elsewhere: LinkOwner[] } {
  const linked = owners.filter(({ link }) => isLinkTo(link ?? undefined, repo, number));
  const rest = owners.filter((owner) => !linked.includes(owner));
  return { linked, here: rest.filter(({ places }) => places.length > 0), elsewhere: rest.filter(({ places }) => !places.length) };
}

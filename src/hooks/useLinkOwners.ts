import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { agentSessionClient } from '../lib/agent-session-client';
import { linkOwners, type LinkOwner } from '../lib/link-owners-model';
import { DRIVER_LABELS } from '../lib/session-capabilities';
import { stageWindowStore } from '../lib/stage-window-store';
import { workstreamClient } from '../lib/workstream-client';
import type { ForgePlace } from '../types';
import { useForgeLinks } from './useForgeLinks';

/** Every conversation and Workstream the pull request of `repos` (its own repository and its source) can belong to. `ready`: their folders were looked up. */
export function useLinkOwners(repos: readonly string[]): { owners: LinkOwner[]; ready: boolean } {
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const { windows } = useSyncExternalStore(stageWindowStore.subscribe, stageWindowStore.getSnapshot);
  const { snapshot } = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const { links } = useForgeLinks();
  const [places, setPlaces] = useState<ForgePlace[]>([]);
  const [ready, setReady] = useState(false);
  const workstreams = snapshot?.workstreams;

  const wanted = [...new Set(repos)].join('\n');
  const folders = [
    ...sessions.map(({ id, cwd, status }) => `${id} ${cwd} ${status === 'closed'}`),
    ...(workstreams ?? []).map(({ id, repos: own }) => `${id} ${own.map(({ rootPath }) => rootPath).join(' ')}`),
  ].join('\n');
  useEffect(() => {
    let live = true;
    const read = () => void window.vibeMeet.forge?.places({ repos: wanted.split('\n') })
      .then((reply) => { if (live && reply.ok) setPlaces(reply.value); }).catch(() => undefined)
      .finally(() => { if (live) setReady(true); });
    read();
    // A branch may have been switched in another program meanwhile.
    window.addEventListener('focus', read);
    return () => {
      live = false;
      window.removeEventListener('focus', read);
    };
  }, [wanted, folders]);

  const owners = useMemo(() => linkOwners({
    sessions, workstreams: workstreams ?? [], links, places,
    titleOf: ({ id, provider, title }) => {
      const tab = windows.find((win) => win.type === 'agent-session' && win.workerId === id)?.title;
      return (tab && tab !== `${DRIVER_LABELS[provider]} 会话` ? tab : title) || '新对话';
    },
  }), [sessions, workstreams, links, places, windows]);
  return { owners, ready };
}

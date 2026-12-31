import { useEffect, useState } from 'react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import type { TrustedCommand } from '../../types';
import { Button } from '../ui';

/** Commands the person allowed for every agent of this Workstream; hidden while there are none. */
export function TrustedCommandsSection({ workstreamId, locked }: { workstreamId: string; locked: boolean }) {
  const [commands, setCommands] = useState<TrustedCommand[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => void getWorkstreamTransport().trustedCommands({ workstreamId })
      .then((res) => { if (live) { if (res.ok) setCommands(res.commands); setError(res.ok ? null : res.error); } });
    read();
    // An answer given elsewhere changes the Workstream too.
    const off = workstreamClient.subscribeIndex(read);
    return () => { live = false; off(); };
  }, [workstreamId]);
  if (!commands.length && !error) return null;
  const forget = async (id: string) => {
    setBusy(true);
    const res = await getWorkstreamTransport().forgetTrustedCommand({ workstreamId, id });
    setBusy(false);
    if (res.ok) setCommands(res.commands);
    setError(res.ok ? null : res.error);
  };
  return (
    <section className="ams-section" aria-label="不再询问的命令">
      <div className="ams-section-head"><h3>不再询问的命令</h3></div>
      <p>这个 Workstream 里的 Agent 运行完全相同的命令时直接放行。工作树边界、Git 限制和联网开关照常检查。</p>
      {error && <p className="ams-error" role="alert">{error}</p>}
      <ul className="ws-trusted-commands">
        {commands.map((command) => (
          <li key={command.id}>
            <code title={command.summary}>{command.summary}</code>
            <Button variant="ghost" size="sm" disabled={locked || busy} aria-label={`撤销：${command.summary}`} onClick={() => void forget(command.id)}>撤销</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

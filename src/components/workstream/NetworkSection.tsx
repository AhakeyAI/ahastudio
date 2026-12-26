import { useState } from 'react';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { Switch } from '../ui';

/** Shown while the Orchestrator's CLI has no network switch in its composer (only Codex has one). */
export function NetworkSection({ workstreamId, network, locked }: { workstreamId: string; network: boolean; locked: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (next: boolean) => {
    setBusy(true);
    const res = await getWorkstreamTransport().setNetwork({ workstreamId, network: next });
    setBusy(false);
    setError(res.ok ? null : res.error);
  };
  return (
    <section className="ams-section" aria-label="联网">
      <div className="ams-section-head">
        <h3>联网</h3>
        <Switch checked={network} size="sm" disabled={locked || busy} aria-label="子 Agent 联网" onCheckedChange={(next) => void change(next)} />
      </div>
      <p>子 Agent 能否联网，以及能否推送到远程，下一轮生效。关闭后，Codex 子 Agent 由系统沙箱断网；其他 CLI 只能拦住已知的联网命令。</p>
      {error && <p className="ams-error" role="alert">{error}</p>}
    </section>
  );
}

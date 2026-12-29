// Adapted from Orca 9632b2a32d1, browser-pane/new-tab/BrowserNewTabPage.tsx.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import { ArrowUpRight, CornerDownLeft, Globe, Server, History, Plus } from 'lucide-react';

export function NewTab({
  current,
  sites,
  cwd,
  navigate,
  edit,
}: {
  current: string;
  sites: string[];
  cwd: string;
  navigate: (url: string) => void;
  edit: () => void;
}) {
  const local = sites.filter((s) => /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(s));
  const others = sites.filter((s) => !local.includes(s));
  const host = (s: string) => {
    try {
      return new URL(s).host;
    } catch {
      return s;
    }
  };
  return (
    <section className="ab-start">
      {current && (
        <div className="ab-restore">
          <Globe size={20} />
          <strong>{host(current)}</strong>
          <button onClick={() => navigate(current)}>
            打开站点 <CornerDownLeft />
          </button>
        </div>
      )}
      <h3>
        <Server />
        当前工作区<span>{cwd.split(/[\\/]/).pop()}</span>
      </h3>
      <div className="ab-local">
        {local.map((s) => (
          <button key={s} onClick={() => navigate(s)}>
            <Server />
            {host(s)}
            <ArrowUpRight />
          </button>
        ))}
        <button onClick={edit}>
          <Plus />
          打开本地开发服务<small>localhost</small>
        </button>
      </div>
      {others.length > 0 && (
        <>
          <h3>
            <History />
            最近访问
          </h3>
          <div className="ab-recent">
            {others.slice(0, 8).map((s) => (
              <button key={s} title={s} onClick={() => navigate(s)}>
                <b>
                  {host(s)
                    .replace(/^www\./, '')[0]
                    ?.toUpperCase()}
                </b>
                <span>{host(s)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

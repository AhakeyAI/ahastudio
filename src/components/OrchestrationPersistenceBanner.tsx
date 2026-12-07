import { useState, useSyncExternalStore } from 'react';
import { workstreamClient } from '../lib/workstream-client';
import { resolvePersistenceBanners } from '../lib/workstream-panel-model';

/**
 * Persistence health banner. The v1 orchestration snapshot is read-only history now (W4b);
 * only Workstream session persistence still reports health.
 */
export function OrchestrationPersistenceBanner() {
  const workstreamState = useSyncExternalStore(
    (listener) => workstreamClient.subscribe(listener),
    () => workstreamClient.getSnapshot(),
  );
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  const activeWsScope = workstreamState.snapshot?.activeWorkstreamId ?? 'global';
  const bannerKey = (entry: { source: 'orchestration' | 'workstream'; status: string }) =>
    entry.source === 'workstream' ? `${entry.source}:${activeWsScope}:${entry.status}` : `${entry.source}:${entry.status}`;

  const banners = resolvePersistenceBanners({
    workstream: workstreamState.snapshot?.persistenceHealth ?? null,
  }).filter((entry) => !(entry.dismissible && dismissed.has(bannerKey(entry))));

  if (banners.length === 0) return null;

  const dismiss = (key: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  return (
    <div className="orchestration-persistence-banner-stack">
      {banners.map((entry) => {
        const key = bannerKey(entry);
        return (
          <div
            key={key}
            className={`orchestration-persistence-banner orchestration-persistence-banner--${entry.status}`}
            role="alert"
            title={entry.detail ?? undefined}
          >
            <span>{entry.message}</span>
            {entry.dismissible && (
              <button type="button" aria-label="关闭提示" onClick={() => dismiss(key)}>
                ×
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

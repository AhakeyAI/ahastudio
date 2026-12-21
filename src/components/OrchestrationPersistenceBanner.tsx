import { useEffect, useState, useSyncExternalStore } from 'react';
import { workstreamClient } from '../lib/workstream-client';
import { resolvePersistenceBanners } from '../lib/workstream-panel-model';
import { exportDiagnosticsBundle } from '../lib/renderer-diagnostics';
import type { PersistenceFatalState } from '../types';

/** The storage worker failure reported by main, read once on mount and then pushed. */
function usePersistenceFatal(): PersistenceFatalState | null {
  const [state, setState] = useState<PersistenceFatalState | null>(null);
  useEffect(() => {
    const diagnostics = window.vibeMeet?.diagnostics;
    if (!diagnostics) return undefined;
    let live = true;
    void diagnostics.persistenceState().then((current) => { if (live && current) setState(current); }, () => {});
    const off = diagnostics.onPersistenceFatal((next) => { if (live) setState(next); });
    return () => { live = false; off(); };
  }, []);
  return state;
}

/**
 * Persistence health banner. The v1 orchestration snapshot is read-only history now (W4b);
 * Workstream session persistence and the Profile's storage worker still report health.
 */
export function OrchestrationPersistenceBanner() {
  const workstreamState = useSyncExternalStore(
    (listener) => workstreamClient.subscribe(listener),
    () => workstreamClient.getSnapshot(),
  );
  const storageFatal = usePersistenceFatal();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [exporting, setExporting] = useState(false);

  const activeWsScope = workstreamState.snapshot?.activeWorkstreamId ?? 'global';
  const bannerKey = (entry: { source: 'orchestration' | 'workstream' | 'storage'; status: string }) =>
    entry.source === 'workstream' ? `${entry.source}:${activeWsScope}:${entry.status}` : `${entry.source}:${entry.status}`;

  const banners = resolvePersistenceBanners({
    workstream: workstreamState.snapshot?.persistenceHealth ?? null,
    storage: storageFatal,
  }).filter((entry) => !(entry.dismissible && dismissed.has(bannerKey(entry))));

  if (banners.length === 0) return null;

  const dismiss = (key: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const exportBundle = async () => {
    if (exporting) return;
    setExporting(true);
    try { await exportDiagnosticsBundle(); } finally { setExporting(false); }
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
            {entry.source === 'storage' && (
              <button
                type="button"
                className="orchestration-persistence-banner-action"
                onClick={() => void exportBundle()}
                disabled={exporting}
              >
                {exporting ? '正在导出…' : '导出诊断包'}
              </button>
            )}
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

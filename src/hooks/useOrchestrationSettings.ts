import { useCallback, useEffect, useState } from 'react';
import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';

export interface OrchestrationSettingsModel {
  /** False where the bridge does not offer these settings at all. */
  available: boolean;
  /** Null until the first read finished. */
  settings: OrchestrationSettings | null;
  error: string | null;
  save: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function useOrchestrationSettings(): OrchestrationSettingsModel {
  const api = window.vibeMeet.orchestrationSettings;
  const [settings, setSettings] = useState<OrchestrationSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      const next = await api.get();
      if (next) {
        setSettings(next);
        setError(null);
      }
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, [api]);

  useEffect(() => {
    void load();
    return api?.onChanged?.(() => { void load(); });
  }, [api, load]);

  const save = useCallback(async (patch: OrchestrationSettingsPatch) => {
    if (!api) return false;
    setError(null);
    try {
      const result = await api.set(patch);
      if (!result.ok) {
        setError(result.error);
        return false;
      }
      setSettings(result.settings);
      return true;
    } catch (cause) {
      setError(messageOf(cause));
      return false;
    }
  }, [api]);

  return { available: Boolean(api), settings, error, save };
}

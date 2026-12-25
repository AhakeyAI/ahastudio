import { useEffect, useState } from 'react';
import { projectKey } from '../lib/sidebar-layout';

const REFRESH_DELAY_MS = 400;

/** Current Git branch of each folder, keyed by `projectKey`; folders without one are absent. */
export function useFolderBranches(folders: readonly string[]): ReadonlyMap<string, string> {
  const [branches, setBranches] = useState<ReadonlyMap<string, string>>(new Map());
  const wanted = [...new Map(folders.map((path) => [projectKey(path), path])).values()].sort().join('\n');
  useEffect(() => {
    const git = window.vibeMeet?.git;
    if (!git || !wanted) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const rows = await Promise.all(wanted.split('\n').map(async (path) => {
        const res = await git.inspect({ cwd: path }).catch(() => null);
        return [projectKey(path), res?.ok ? res.branch : null] as const;
      }));
      if (!live) return;
      const next = new Map(rows.filter((row): row is readonly [string, string] => Boolean(row[1])));
      setBranches((prev) => (prev.size === next.size && [...next].every(([key, value]) => prev.get(key) === value) ? prev : next));
    };
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void read(), REFRESH_DELAY_MS);
    };
    void read();
    const off = git.onChanged?.(refresh);
    // A branch switched in a terminal sends no event; coming back to the window catches it.
    window.addEventListener('focus', refresh);
    return () => {
      live = false;
      clearTimeout(timer);
      off?.();
      window.removeEventListener('focus', refresh);
    };
  }, [wanted]);
  return branches;
}

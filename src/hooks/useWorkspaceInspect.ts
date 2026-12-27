import { useCallback, useEffect, useState } from 'react';
import type { WorkspaceInspectResult } from '../types';
import { projectFromInspect } from '../lib/quick-start-model';

async function inspect(cwd: string): Promise<WorkspaceInspectResult> {
  try {
    return await window.vibeMeet.workspace?.inspect({ cwd, checkSelectable: true })
      ?? { ok: false, code: 'unavailable', error: '工作区检查不可用' };
  } catch {
    return { ok: false, code: 'inspect-failed', error: '工作区检查失败，请重试。' };
  }
}
export async function inspectProjectDirectory(cwd: string) {
  return projectFromInspect(cwd, await inspect(cwd));
}

export function useWorkspaceInspect(cwd?: string | null) {
  const [state, setState] = useState<{ cwd: string; result: WorkspaceInspectResult }>();
  const [revision, bump] = useState(0);
  const refresh = useCallback(() => bump(n => n + 1), []);
  useEffect(() => {
    if (!cwd) return;
    let current = true;
    void inspect(cwd).then(result => { if (current) setState({ cwd, result }); });
    const off = window.vibeMeet.git?.onChanged?.(refresh);
    window.addEventListener('focus', refresh);
    return () => { current = false; off?.(); window.removeEventListener('focus', refresh); };
  }, [cwd, revision, refresh]);
  return { result: state?.cwd === cwd ? state?.result : undefined, refresh };
}

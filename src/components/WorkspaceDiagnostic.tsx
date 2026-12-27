import { useState } from 'react';
import type { QuickStartProject } from '../lib/quick-start-model';

export function WorkspaceDiagnostic({ project }: { project: QuickStartProject }) {
  const [feedback, setFeedback] = useState('');
  const windows = /^[A-Za-z]:[\\/]/.test(project.path);
  const quoted = "'" + project.path.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const command = 'git config --global --add safe.directory ' + quoted;
  return <span role="alert">
    {project.name} · {project.error}
    {project.errorCode === 'dubious-ownership' && <>
      请先核实仓库所有者，仅在信任时手动执行。
      {!/[\r\n\0]/.test(project.path) && <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(command); setFeedback('已复制'); }
        catch { setFeedback('复制失败'); }
      }}>{feedback || (windows ? '复制 PowerShell 命令' : '复制 safe.directory 命令')}</button>}
    </>}
  </span>;
}

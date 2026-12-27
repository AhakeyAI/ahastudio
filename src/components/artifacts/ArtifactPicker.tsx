import { useEffect, useState } from 'react';
import type { ArtifactOpen, ArtifactDescriptor } from '../../types';
export function ArtifactPicker({
  cwd,
  snapshotId,
  onOpen,
}: {
  cwd: string;
  snapshotId?: string;
  onOpen: (input: ArtifactOpen) => void;
}) {
  const [list, setList] = useState<ArtifactDescriptor[]>([]);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setError('正在查找产物…');
    setList([]);
    window.vibeMeet.artifacts
      .detect({ cwd, snapshotId })
      .then((res) => {
        if (!active) return;
        if (!res.ok) setError(res.error);
        else {
          setList(res.artifacts);
          setError(res.artifacts.length ? '' : '没有可预览的产物');
        }
      })
      .catch(() => {
        if (active) setError('产物读取失败');
      });
    return () => {
      active = false;
    };
  }, [cwd, expanded, snapshotId]);
  return (
    <div className="art-picker">
      <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        {snapshotId ? '在产物舞台查看此版本' : '产物与运行中终端'}
      </button>
      {expanded && (
        <div>
          {snapshotId && <div>构建目录不随历史快照回滚，仅可在工作区查看最新构建。</div>}
          {error || (
            <select
              aria-label="选择产物"
              value=""
              onChange={(e) => {
                const d = list.find((v) => v.artifactId === e.target.value);
                if (d) {
                  setExpanded(false);
                  onOpen({ cwd, kind: d.kind, entry: d.entry, snapshotId });
                }
              }}
            >
              <option value="" disabled>
                选择产物
              </option>
              {list.map((d) => (
                <option key={d.artifactId} value={d.artifactId}>
                  {d.kind === 'terminal-cli' ? d.title : d.entry}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
    </div>
  );
}

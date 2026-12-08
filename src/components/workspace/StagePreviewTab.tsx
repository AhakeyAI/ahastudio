import { memo, useMemo, useSyncExternalStore } from 'react';
import { FileWarning } from 'lucide-react';
import { previewRefreshSignal } from '../../lib/preview-refresh-signal';
import { decodeStagePreview } from '../../lib/stage-preview';
import type { StageWindow } from '../../lib/stage-window-store';
import { PanelPreview, type AgentPromptDelivery, type AgentPromptTarget } from '../PanelPreview';
import '../workspace-right-panel.css';

const PAUSED_SUBSCRIPTION = () => () => {};

/**
 * A file / diff preview opened on the main stage. Not a PTY: no search, split or close
 * confirmation. A hidden (retained) tab ignores refresh signals until it is shown again, then
 * catches up once; scroll position and the picked lines survive tab switches.
 */
export const StagePreviewTab = memo(function StagePreviewTab({
  win, hidden, agentTargets, onAgentPromptSent, onClose,
}: {
  win: StageWindow;
  hidden: boolean;
  agentTargets: readonly AgentPromptTarget[];
  onAgentPromptSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  onClose: (windowId: string) => void;
}) {
  const preview = useMemo(() => decodeStagePreview(win.filePath), [win.filePath]);
  const token = useSyncExternalStore(hidden ? PAUSED_SUBSCRIPTION : previewRefreshSignal.subscribe, previewRefreshSignal.get);
  if (!preview) {
    return (
      <div className="wrp-stage-preview">
        <div className="wrp-stage-missing" role="alert">
          <FileWarning size={22} />
          <p>无法恢复这个预览标签页</p>
          <button type="button" className="wrp-btn" onClick={() => onClose(win.id)}>关闭标签页</button>
        </div>
      </div>
    );
  }
  return (
    <div className="wrp-stage-preview">
      <PanelPreview
        target={preview.target}
        rootPath={preview.rootPath}
        refreshToken={token}
        agentTargets={agentTargets}
        onAgentPromptSent={onAgentPromptSent}
        onClose={() => onClose(win.id)}
        variant="stage"
      />
    </div>
  );
});

import { Globe, FileDiff, FileText } from 'lucide-react';
import { stagePreviewKind } from '../../lib/stage-preview';

/** Tab / sidebar / quick-jump icon of a main-stage preview: a diff or a plain file. */
export function StageFileIcon({ win, size = 14 }: { win: { type: string; filePath?: string }; size?: number }) {
  if (win.type === 'artifact') return <Globe size={size} aria-hidden="true" />;
  return stagePreviewKind(win) === 'diff' ? <FileDiff size={size} aria-hidden="true" /> : <FileText size={size} aria-hidden="true" />;
}

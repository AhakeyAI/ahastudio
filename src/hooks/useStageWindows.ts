import { useSyncExternalStore, useCallback, useEffect } from 'react';
import {
  stageWindowStore,
  type StagePaneMeta,
  type StageWindow,
  type StageWindowOptions,
  type StageWindowType,
} from '../lib/stage-window-store';
import type { PaneNavigateDirection, SplitDirection, SplitNodePath } from '../lib/terminal-pane-tree';

export function useRemoteTabSync(windows: StageWindow[]) {
  const watchedRemoteTabs = JSON.stringify(windows.flatMap(win =>
    win.remote && win.remote.availability !== 'revoked'
      ? [[win.remote.dispatchId, win.remote.attemptId]] : []));
  useEffect(() => {
    const collaboration = window.vibeMeet?.collaboration;
    const ids = JSON.parse(watchedRemoteTabs) as [string, string][];
    if (!ids.length || !collaboration) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const rows = await collaboration.listRemoteTasks().catch(() => []);
      if (!active) return;
      let needsFastRefresh = false;
      for (const [id, attemptId] of ids) {
        const row = Array.isArray(rows)
          ? rows.find(row => row.dispatchId === id && row.attemptId === attemptId) : undefined;
        if (!row || row.revoked) {
          stageWindowStore.setRemoteAvailability(id, row?.revoked ? 'revoked' : 'waiting');
        } else {
          // Released tabs still display history, so keep checking their access at idle cadence.
          if (!row.released) needsFastRefresh = true;
          stageWindowStore.setRemoteStatus(row);
        }
      }
      timer = setTimeout(() => void refresh(), needsFastRefresh ? 800 : 3_000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [watchedRemoteTabs]);
}

export function useStageWindows() {
  const state = useSyncExternalStore(
    stageWindowStore.subscribe,
    stageWindowStore.getSnapshot,
    stageWindowStore.getSnapshot,
  );

  const createWindow = useCallback((type: StageWindowType, opts?: StageWindowOptions) => {
    void stageWindowStore.createWindow(type, opts);
  }, []);

  const closeWindow = useCallback((id: string) => {
    void stageWindowStore.closeWindow(id);
  }, []);

  const setActiveWindow = useCallback((id: string) => {
    void stageWindowStore.setActiveWindow(id);
  }, []);

  const renameWindow = useCallback((id: string, title: string) => {
    stageWindowStore.renameWindow(id, title);
  }, []);

  const openFile = useCallback((filePath: string) => {
    void stageWindowStore.openFile(filePath);
  }, []);

  const splitPane = useCallback(
    (
      windowId: string,
      targetLeafId: string,
      direction: SplitDirection,
      opts?: { cwd?: string; localCliId?: string; shellId?: string; title?: string },
    ) => stageWindowStore.splitPane(windowId, targetLeafId, direction, opts),
    [],
  );

  const focusPane = useCallback((windowId: string, leafId: string) => {
    stageWindowStore.focusPane(windowId, leafId);
  }, []);

  const focusNeighborPane = useCallback(
    (windowId: string, direction: PaneNavigateDirection) =>
      stageWindowStore.focusNeighborPane(windowId, direction),
    [],
  );

  const closePane = useCallback((windowId: string, leafId: string) => {
    void stageWindowStore.closePane(windowId, leafId);
  }, []);

  const updateSplitRatio = useCallback(
    (windowId: string, path: SplitNodePath, ratio: number, persist = true) => {
      stageWindowStore.updateSplitRatio(windowId, path, ratio, persist);
    },
    [],
  );

  const equalizePanes = useCallback((windowId: string) => {
    stageWindowStore.equalizePanes(windowId);
  }, []);

  const updatePaneMeta = useCallback(
    (windowId: string, leafId: string, patch: Partial<Omit<StagePaneMeta, 'id'>>) => {
      stageWindowStore.updatePaneMeta(windowId, leafId, patch);
    },
    [],
  );

  const getWindowLeafIds = useCallback(
    (windowId: string) => stageWindowStore.getWindowLeafIds(windowId),
    [],
  );

  const getActiveLeafId = useCallback(
    (win: StageWindow) => stageWindowStore.getActiveLeafId(win),
    [],
  );

  return {
    windows: state.windows,
    activeWindowId: state.activeWindowId,
    createWindow,
    closeWindow,
    setActiveWindow,
    renameWindow,
    openFile,
    splitPane,
    focusPane,
    focusNeighborPane,
    closePane,
    updateSplitRatio,
    equalizePanes,
    updatePaneMeta,
    getWindowLeafIds,
    getActiveLeafId,
  };
}

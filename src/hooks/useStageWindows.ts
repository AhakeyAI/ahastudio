import { useSyncExternalStore, useCallback, useEffect } from 'react';
import {
  stageWindowStore,
  type StagePaneMeta,
  type StageWindow,
  type StageWindowOptions,
  type StageWindowType,
} from '../lib/stage-window-store';
import type { PaneNavigateDirection, SplitDirection, SplitNodePath } from '../lib/terminal-pane-tree';

type RemoteTasks = Awaited<ReturnType<Window['vibeMeet']['collaboration']['listRemoteTasks']>>;
const subscribers = new Set<() => void>();
const uninitialized: RemoteTasks = [];
let tasks: RemoteTasks = uninitialized;
let timer: ReturnType<typeof setTimeout>;
let generation = 0;

function subscribeTasks(notify: () => void) {
  subscribers.add(notify);
  if (subscribers.size === 1) {
    const current = ++generation;
    const refresh = async () => {
      const rows = await window.vibeMeet?.collaboration?.listRemoteTasks?.().catch(() => []);
      if (current !== generation) return;
      const next = Array.isArray(rows) ? rows : [];
      if (tasks === uninitialized || JSON.stringify(tasks) !== JSON.stringify(next)) {
        tasks = next;
        subscribers.forEach(listener => listener());
      }
      const needsFastRefresh = tasks.some(row => !row.revoked && !row.released);
      timer = setTimeout(refresh, needsFastRefresh ? 800 : 3_000);
    };
    void refresh();
  }
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      ++generation;
      clearTimeout(timer);
      tasks = uninitialized;
    }
  };
}

const noTasks: RemoteTasks = [];
const skip = () => () => {};
export function useRemoteTasks(enabled = true) {
  return useSyncExternalStore(enabled ? subscribeTasks : skip, () => enabled ? tasks : noTasks);
}

export function useRemoteTabSync(windows: StageWindow[]) {
  const watchedRemoteTabs = JSON.stringify(windows.flatMap(win =>
    win.remote && win.remote.availability !== 'revoked'
      ? [[win.remote.dispatchId, win.remote.attemptId]] : []));
  const rows = useRemoteTasks(watchedRemoteTabs !== '[]');
  useEffect(() => {
    if (rows === uninitialized) return;
    for (const [id, attemptId] of JSON.parse(watchedRemoteTabs) as [string, string][]) {
      const row = rows.find(row => row.dispatchId === id && row.attemptId === attemptId);
      if (!row || row.revoked) {
        stageWindowStore.setRemoteAvailability(id, row?.revoked ? 'revoked' : 'waiting');
      } else {
        stageWindowStore.setRemoteStatus(row);
      }
    }
  }, [rows, watchedRemoteTabs]);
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

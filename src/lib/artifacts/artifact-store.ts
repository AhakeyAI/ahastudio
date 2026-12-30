import type { ArtifactOpen, ArtifactResult, ProbeState } from '../../types';
import { launcherPrefs } from '../launcher-catalog';
import { stageWindowStore, type StageWindow } from '../stage-window-store';

const states = new Map<string, ProbeState>();
const listeners = new Set<() => void>();
const restoring = new Map<string, Promise<string>>();
const notify = () => {
  for (const listener of listeners) listener();
};
if (typeof window !== 'undefined') {
  window.vibeMeet?.artifactView?.onState((state) => {
    if (states.has(state.instanceId)) {
      if(state.reselect){window.dispatchEvent(new CustomEvent('room-reselect',{detail:state.instanceId}));return}
      if(state.roomOpen!==undefined)return;
      if (state.roomRecall) {
        const packet = state.roomRecall;
        const instance = state.instanceId;
        const report = (error = '') => window.dispatchEvent(new CustomEvent('room-recall-result', {detail:{instance,error}}));
        report();
        void import('./evidence-bus').then((m) => m.artifactEvidenceBus.recallEvidence(packet,instance))
          .then(ok => { if (!ok) report('引用定位失败，请切回引用文件的原版和预览模式后重试。'); })
          .catch(e => report(e.message || '无法打开原版本，请先切回原预览模式。'));
        return;
      }
      if (state.versionResult) {
        const win = stageWindowStore.getSnapshot().windows.find((w) => w.instanceId === state.instanceId);
        if (win) register(state.versionResult, false, win.id);
        return;
      }
      states.set(state.instanceId, state);
      notify();
    }
  });
  stageWindowStore.subscribe(() => {
    const live = new Set(stageWindowStore.getSnapshot().windows.map((w) => w.instanceId));
    for (const id of states.keys())
      if (!live.has(id)) {
        states.delete(id);
        notify();
      }
  });
}
function register(result: ArtifactResult, activate: boolean, id?: string) {
  states.set(result.instanceId, { instanceId: result.instanceId, ...result.state });
  const windowId = stageWindowStore.openArtifact(result, activate, id);
  if (!stageWindowStore.getSnapshot().windows.some((w) => w.instanceId === result.instanceId))
    states.delete(result.instanceId);
  notify();
  return windowId;
}
async function open(input: ArtifactOpen, activate: boolean, id?: string) {
  const result = input.kind === 'room-centered' ? await window.vibeMeet.artifacts.centered({cwd:input.cwd}) : await window.vibeMeet.artifacts.open(input);
  if (!result.ok) throw new Error(result.error);
  return register(result, activate, id);
}
export const artifactStore = {
  register,
  open,
  // Send the preference with the request itself. A crop may open and dispatch
  // a room without mounting a sidebar or waiting for a renderer effect.
  room(instanceId: string, sidebar = false) {
    const preferredCli = launcherPrefs.getSnapshot().defaultOrchestratorCli;
    return window.vibeMeet.artifacts.room({ instanceId, sidebar, preferredCli });
  },
  roomCrop(instanceId: string, token: string, role?: '开发' | '设计') {
    const preferredCli = launcherPrefs.getSnapshot().defaultOrchestratorCli;
    return window.vibeMeet.artifacts.roomCrop({ instanceId, token, role, preferredCli });
  },
  subscribe(cb: () => void) {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  state: (id: string) => states.get(id),
  restore(win: StageWindow) {
    const pending = restoring.get(win.id);
    if (pending) return pending;
    const { entry, kind, snapshotId } = win.artifact!;
    const job = open({ cwd: win.cwd!, entry, kind, snapshotId }, false, win.id).finally(() =>
      restoring.delete(win.id),
    );
    restoring.set(win.id, job);
    return job;
  },
  async switchVersion(win: StageWindow, snapshotId: string) {
    const result = await window.vibeMeet.artifacts.switchSnapshot({
      instanceId: win.instanceId!,
      snapshotId,
    });
    if (!result.ok) throw new Error(result.error);
    register(result, false, win.id);
  },
};

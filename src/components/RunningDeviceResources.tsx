import { useEffect, useRef, useState } from 'react';
import type { DeviceMetricsSnapshot } from '../../electron/collaboration/protocol';
import { stageWindowStore, type StageWindow } from '../lib/stage-window-store';
import { DeviceResourceCard, type DeviceMetricsHistory } from './DeviceResourceCard';
import { remotePathLabels } from './RemoteTerminalStage';

type Entry = DeviceMetricsHistory & { at: number };
const samples = new Map<string, Entry>();
let machineName = '本机';

export function RunningDeviceResources({ win, ended, ptyId, remoteTaskId }: { win?: StageWindow; ended: boolean; ptyId?: string; remoteTaskId?: string }) {
  const remote = win?.remote;
  const key = remote?.deviceId ?? 'local';
  const dispatchId = remote?.dispatchId;
  const targetId = remote ? remoteTaskId : ptyId ?? win?.workerId;
  const attemptId = remote?.attemptId;
  const paused = ended || !!remote?.availability || !!remote?.offline;
  const [expanded, setExpanded] = useState(false);
  const [unsupported, setUnsupported] = useState<string>();
  const [, render] = useState(0);
  const target = useRef({ targetId, dispatchId, expanded });
  target.current = { targetId, dispatchId, expanded };
  const applyWatch = useRef<() => void>(() => {});
  const tabId = win?.id;

  useEffect(() => {
    if (paused || !dispatchId || !tabId) return;
    let disposed = false;
    void window.vibeMeet.collaboration.getRemoteDeviceName(dispatchId).then(name => {
      if (!disposed && typeof name === 'string' && name !== key) stageWindowStore.setRemoteName(tabId, name);
    }).catch(() => {});
    return () => { disposed = true; };
  }, [dispatchId, key, paused, tabId]);

  useEffect(() => {
    if (paused) return;
    let disposed = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let started = Date.now();
    const local = window.vibeMeet?.systemMetrics;
    const collaboration = window.vibeMeet?.collaboration;
    const update = (snapshot: DeviceMetricsSnapshot, at: number) => {
      if (disposed || document.hidden) return;
      const previous = samples.get(key);
      if (previous && previous.at >= at) return;
      samples.delete(key);
      samples.set(key, { at, snapshot,
        points: [...(previous?.points.slice(-19) ?? []), snapshot] });
      const leastRecent = samples.keys().next().value;
      if (samples.size > 64 && leastRecent !== undefined) samples.delete(leastRecent);
      setUnsupported(undefined);
      render(value => value + 1);
    };
    const unsubscribe = key === 'local' ? local?.onUpdate(snapshot => {
      machineName = snapshot.deviceName || machineName;
      update(snapshot, snapshot.timestamp);
    }) : undefined;

    applyWatch.current = () => {
      const { dispatchId, expanded, targetId } = target.current;
      if (disposed) return;
      if (key === 'local') {
        if (!document.hidden) void local?.setDetailActive({ enabled: expanded, targetId }).catch(() => {});
      } else if (dispatchId && attemptId && !document.hidden) {
        void collaboration?.watchDeviceMetrics({ dispatchId, attemptId, detailActive: expanded }).catch(() => {});
      }
    };

    const visibility = (event?: Event) => {
      clearInterval(poll);
      const visible = !disposed && !document.hidden;
      if (key === 'local') {
        void local?.setSubscribed(visible).then(() => {
          if (visible) applyWatch.current();
        }).catch(() => {});
        return;
      }
      if (!visible) {
        void collaboration?.watchDeviceMetrics(null).catch(() => {});
        return;
      }
      if (event) applyWatch.current();
      started = Date.now();
      poll = setInterval(() => {
        if (Date.now() - Math.max(started, samples.get(key)?.at ?? 0) > 7_000) setUnsupported(key);
        void collaboration?.latestDeviceMetrics(key).then(sample => {
          if (sample?.snapshot && Number.isFinite(sample.receivedAt)) update(sample.snapshot, sample.receivedAt);
        }).catch(() => {});
      }, 700);
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', visibility);
      visibility();
      applyWatch.current = () => {};
      unsubscribe?.();
    };
  }, [attemptId, key, paused]);

  useEffect(() => {
    applyWatch.current();
  }, [attemptId, dispatchId, expanded, key, paused, targetId, remote?.status]);

  const history = samples.get(key);
  const deviceName = remote ? remote.deviceName === key ? '远端设备' : remote.deviceName : machineName;
  return <DeviceResourceCard name={deviceName} targetId={targetId}
    badge={!remote ? '本机' : remote.availability === 'revoked' ? '授权已撤销' :
      remote.offline || remote.availability ? '等待重连' : remote.path ? remotePathLabels[remote.path] : '连接中'}
    ended={ended} unsupported={unsupported === key && !paused} history={remote?.availability === 'revoked' ? undefined : history}
    expanded={expanded} onExpanded={setExpanded} />;
}

import { useEffect, useRef, useState } from 'react';
import { stageWindowStore, type StageWindow } from '../lib/stage-window-store';
import { terminalSessionStore } from '../lib/terminal-session-store';
import type { TerminalRestoreEvent } from '../types';
import type { TransportPathKind } from '../../electron/collaboration/peer-data-channel';

export const remotePathLabels: Record<TransportPathKind, string> = {
  'lan-direct': '局域网直连', 'p2p-direct': 'P2P 直连', 'hub-ws-relay': 'Hub 中继',
};

const terminalClosedMessages: Record<string, string> = {
  AUTH_INVALID: '设备登录已失效，终端查看已关闭。',
  STALE_STREAM_BINDING: '原执行已结束，终端查看已关闭。',
  STREAM_REVOKED: '授权已撤销，终端查看已关闭。',
  STREAM_CLOSED: '远端执行已结束，终端查看已关闭。',
  STREAM_FORBIDDEN: '当前设备无权查看该终端。',
  STREAM_UPGRADE_REQUIRED: '请将协作 Hub 和两端 AhaStation 升级后重新打开终端。',
  STREAM_ENCRYPTION_UNSUPPORTED: '当前版本无法读取加密终端流，查看已关闭。',
  STREAM_PROTOCOL_ERROR: '终端输出格式无效，查看已关闭。',
};

export function RemoteTerminalStage({ win }: { win: StageWindow }) {
  const dispatchId = win.remote!.dispatchId;
  const canvas = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState('正在连接终端…');
  const [takenOver, setTakenOver] = useState(false);
  const [transport, setTransport] = useState<{ path: TransportPathKind; detail?: string }>();

  useEffect(() => {
    stageWindowStore.setRemotePath(win.id, transport?.path, transport?.detail);
  }, [win.id, transport]);

  useEffect(() => {
    const host = canvas.current!;
    const api = window.vibeMeet.collaboration;
    const ptyId = 'readonly-' + crypto.randomUUID();
    const viewerId = crypto.randomUUID();
    setTransport(undefined);
    let disposed = false;
    let opened = false;
    let closed = false;
    const closeView = async () => {
      if (!opened) return;
      opened = false;
      await api.closeTerminalView(viewerId).catch(() => undefined);
    };
    let localSequence = 0;
    let rendering = Promise.resolve();
    let onData: ((event: { ptyId: string; data: string; sequence: number }) => void) | undefined;
    let onRestore: ((snapshot: TerminalRestoreEvent) => void) | undefined;
    const session = terminalSessionStore.acquire(ptyId, {
      expectedPtyId: ptyId,
      remoteGeometry: true,
      attach: async () => ({ ok: true, ptyId, replay: '' }),
      onData: listener => { onData = listener; return () => { onData = undefined; }; },
      onRestore: listener => { onRestore = listener; return () => { onRestore = undefined; }; },
      onExit: () => () => {},
      dispose: closeView,
    });
    session.mount(host, { focus: false });

    function fail(error: unknown) {
      if (!disposed) {
        setTransport(undefined);
        setStatus(error instanceof Error ? error.message : '终端查看已关闭。');
      }
    }

    const unsubscribe = api.onTerminalView(update => {
      if (disposed || update.viewerId !== viewerId) return;
      const { page } = update;
      rendering = rendering.then(async () => {
        if (disposed || closed) return;
        if (page.state === 'streaming' && page.transportPath) {
          const { transportPath: path, transportDetail: detail } = page;
          setTransport(current => current?.path === path && current.detail === detail ? current : { path, detail });
        } else setTransport(undefined);
        if (page.state === 'closed') {
          closed = true;
          unsubscribe();
          void closeView();
          setTakenOver(false);
          setStatus(terminalClosedMessages[page.code] ?? '终端查看已关闭。');
          return;
        }
        if (page.state === 'reconnecting') {
          setStatus('正在重新连接…');
          return;
        }
        setTakenOver(page.takenOver);
        setStatus(page.state === 'waiting' ? '正在等待终端输出…' : '');
        for (const frame of page.frames) {
          const sequence = ++localSequence;
          if (frame.kind === 'resize' && frame.cols && frame.rows) {
            session.terminal.resize(frame.cols, frame.rows);
          } else if (frame.kind === 'snapshot') {
            onRestore?.({ ptyId, sequence, cols: frame.cols, rows: frame.rows, replay: frame.data });
          } else onData?.({ ptyId, sequence, data: frame.data });
          await new Promise<void>(resolve => session.terminal.write('', resolve));
          if (!disposed && page.streamId) await api.ackTerminalView(viewerId, page.streamId, frame.sequence);
        }
      }).catch(fail);
    });

    void api.openTerminalView(dispatchId, viewerId).then(async result => {
      if (!result.ok) throw new Error(result.error);
      opened = true;
      if (disposed || closed) await closeView();
    }).catch(fail);

    return () => {
      disposed = true;
      unsubscribe();
      session.unmount(host);
      void terminalSessionStore.close(ptyId);
    };
  }, [dispatchId]);

  return (
    <section className="remote-terminal-stage" aria-label={win.title + ' · 只读终端'}>
      <div className="obp-terminal-notice">
        <span>终端内容对发起设备可见。跨输出片段的凭据可能未被遮盖。</span>
        <div className="obp-terminal-notice-meta">
          <span role="status">{takenOver ? 'B 已接管' : ''}</span>
          {transport && <span className="obp-terminal-path" data-path={transport.path} role="status"
            title={transport.detail ?? remotePathLabels[transport.path]}>{remotePathLabels[transport.path]}</span>}
        </div>
      </div>
      {status && <div className="obp-terminal-status" role="status">{status}</div>}
      <div className="obp-terminal-canvas" ref={canvas} />
    </section>
  );
}

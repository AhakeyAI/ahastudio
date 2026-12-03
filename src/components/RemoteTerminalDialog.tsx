import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { terminalSessionStore } from '../lib/terminal-session-store';
import type { TerminalRestoreEvent } from '../types';

const terminalClosedMessages: Record<string, string> = {
  AUTH_INVALID: '设备登录已失效，终端查看已关闭。',
  STALE_STREAM_BINDING: '原执行已结束，终端查看已关闭。',
  STREAM_REVOKED: '授权已撤销，终端查看已关闭。',
  STREAM_CLOSED: '远端执行已结束，终端查看已关闭。',
  STREAM_FORBIDDEN: '当前设备无权查看该终端。',
  STREAM_PROTOCOL_ERROR: '终端输出格式无效，查看已关闭。',
};

export function RemoteTerminalDialog({ dispatchId, label, onClose }: {
  dispatchId: string;
  label: string;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const title = useId();
  const [status, setStatus] = useState('正在连接终端…');
  const [takenOver, setTakenOver] = useState(false);

  useEffect(() => { dialog.current?.showModal(); }, []);

  useEffect(() => {
    const host = canvas.current!;
    const api = window.vibeMeet.collaboration;
    const ptyId = 'readonly-' + crypto.randomUUID();
    let viewerId: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;
    let onData: ((event: { ptyId: string; data: string; sequence: number }) => void) | undefined;
    let onRestore: ((snapshot: TerminalRestoreEvent) => void) | undefined;
    const session = terminalSessionStore.acquire(ptyId, {
      expectedPtyId: ptyId,
      // The Hub stream carries ANSI and sequence numbers, so use the Worker launch geometry.
      fixedSize: { cols: 120, rows: 32 },
      attach: async () => ({ ok: true, ptyId, replay: '' }),
      onData: listener => { onData = listener; return () => { onData = undefined; }; },
      onRestore: listener => { onRestore = listener; return () => { onRestore = undefined; }; },
      onExit: () => () => {},
      dispose: async () => {
        if (viewerId) await api.closeTerminalView(viewerId).catch(() => undefined);
      },
    });
    session.mount(host, { focus: false });

    function fail(error: unknown) {
      if (!disposed) setStatus(error instanceof Error ? error.message : '终端查看已关闭。');
    }

    async function read() {
      const result = await api.readTerminalView(viewerId!);
      if (disposed) return;
      if (!result.ok) throw new Error(result.error);
      const { page } = result;
      if (page.state === 'closed') {
        setTakenOver(false);
        setStatus(terminalClosedMessages[page.code] ?? '终端查看已关闭。');
        return;
      }
      if (page.state === 'reconnecting') {
        setStatus('正在重新连接…');
      } else {
        setTakenOver(page.takenOver);
        setStatus(page.state === 'waiting' ? '正在等待终端输出…' : '');
        for (const frame of page.frames) {
          if (frame.kind === 'snapshot') onRestore?.({ ptyId, sequence: frame.sequence, replay: frame.data });
          else onData?.({ ptyId, sequence: frame.sequence, data: frame.data });
        }
        if (page.frames.length) {
          // A slow renderer must finish writing before fetching another page.
          await new Promise<void>(resolve => session.terminal.write('', resolve));
        }
      }
      if (!disposed) timer = setTimeout(() => void read().catch(fail), 300);
    }

    void api.openTerminalView(dispatchId).then(async result => {
      if (!result.ok) throw new Error(result.error);
      if (disposed) { await api.closeTerminalView(result.viewerId); return; }
      viewerId = result.viewerId;
      await read();
    }).catch(fail);
    return () => {
      disposed = true;
      clearTimeout(timer);
      session.unmount(host);
      void terminalSessionStore.close(ptyId);
    };
  }, [dispatchId]);

  return (
    <dialog ref={dialog} className="obp-terminal-dialog" aria-labelledby={title} onClose={onClose}>
      <header className="obp-terminal-header">
        <h2 id={title}>{label} · 只读终端</h2>
        <button type="button" className="wrp-icon-btn" aria-label="关闭终端查看"
          onClick={() => dialog.current?.close()}><X size={16} /></button>
      </header>
      <div className="obp-terminal-notice">
        <span>终端内容对发起设备可见。跨输出片段的凭据可能未被遮盖。</span>
        <span role="status">{takenOver ? 'B 已接管' : ''}</span>
      </div>
      {status && <div className="obp-terminal-status" role="status">{status}</div>}
      <div className="obp-terminal-canvas" ref={canvas} />
    </dialog>
  );
}

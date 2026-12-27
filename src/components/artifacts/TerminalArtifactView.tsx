import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import type { ArtifactMeta, ArtifactFrame, ProbeState } from '../../types';

export function TerminalArtifactView({
  meta,
  state,
  hidden,
}: {
  meta: ArtifactMeta;
  state: ProbeState;
  hidden: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal>();
  const latest = useRef<ArtifactFrame>();
  const [frame, setFrame] = useState<ArtifactFrame>();
  const [error, setError] = useState('');
  const { instanceId, mode, packet } = state;
  const { snapshotId, entry } = meta;
  const live = snapshotId === 'working';
  const editable = live && mode === 'operate' && !packet && !hidden;
  const canInput = useRef(false);
  canInput.current = editable && !!frame?.alive;
  useEffect(() => {
    const terminal = new Terminal({
      cols: 80,
      rows: 24,
      fontSize: 13,
      theme: terminalSessionStore.getTerminalTheme(),
      scrollback: 0,
      disableStdin: !live,
      cursorBlink: false,
    });
    term.current = terminal;
    terminal.open(ref.current!);
    const input = terminal.onData((data) => {
      if (canInput.current)
        void window.vibeMeet.shellPty.input(entry, data).then((res) => {
          if (!res.ok) setError(res.error ?? '终端输入失败');
        });
    });
    return () => {
      input.dispose();
      terminal.dispose();
      term.current = undefined;
    };
  }, [entry, live]);
  useEffect(() => {
    if (hidden || packet) return;
    let cancelled = false,
      timer: number | undefined;
    const poll = async () => {
      try {
        const res = await window.vibeMeet.artifacts.terminalFrame({ instanceId, snapshotId });
        if (cancelled) return;
        if (!res.ok) throw Error(res.error);
        const next = res.frame;
        const terminal = term.current!;
        if (next.revision !== latest.current?.revision || next.alive !== latest.current?.alive) {
          terminal.resize(next.cols, next.rows);
          terminal.write('\x1b[2J\x1b[H' + next.ansi + '\x1b[?25l', () => {
            if (!cancelled) {
              latest.current = next;
              setFrame(next);
            }
          });
        }
        if (live && next.alive && mode === 'operate') timer = window.setTimeout(poll, 350);
      } catch (e) {
        if (!cancelled) {
          canInput.current = false;
          setFrame(undefined);
          setError(e instanceof Error ? e.message : '读取终端失败');
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [instanceId, snapshotId, mode, hidden, packet]);
  const select = async (startRow: number, endRow: number) => {
    if (!frame) return;
    setError('');
    const res = await window.vibeMeet.artifacts.buildSelectionPacket({
      instanceId,
      snapshotId,
      selection: { type: 'terminal-range', startRow, endRow, revision: frame.revision },
    });
    if (!res.ok) setError(res.error);
  };
  const start = useRef<number>();
  const selected = packet?.selection;
  return (
    <div className="art-document">
      <div>
        {live ? (frame?.alive ? '实时终端' : '终端已结束') : '历史画面 · 只读'} · 拖选行号或选择终端文字
        {frame?.redacted ? ' · 已隐藏敏感行' : ''}
      </div>
      {error && <div role="alert">{error}</div>}
      <div className="art-scroll">
        <div
          className="art-terminal"
          onMouseUp={() => {
            const pos = term.current?.getSelectionPosition();
            if (pos) void select(pos.start.y + 1, pos.end.y + (pos.end.x ? 1 : 0));
          }}
        >
          <div className="art-row-numbers">
            {frame?.lines.map((_, i) => (
              <button
                key={i}
                aria-label={'终端第 ' + (i + 1) + ' 行'}
                data-selected={
                  selected?.type === 'terminal-range' &&
                  i + 1 >= selected.startRow &&
                  i + 1 <= selected.endRow
                }
                onPointerDown={(e) => {
                  e.preventDefault();
                  start.current = i + 1;
                  term.current?.clearSelection();
                }}
                onPointerUp={() => {
                  if (start.current) {
                    void select(Math.min(i + 1, start.current), Math.max(i + 1, start.current));
                    start.current = undefined;
                  }
                }}
              >
                {i + 1}
              </button>
            ))}
          </div>
          <div ref={ref} />
        </div>
      </div>
    </div>
  );
}

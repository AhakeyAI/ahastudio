import type { Readable } from 'node:stream';

// One durable journal serves the desktop's headless CLIs. Pause their pipes, not the
// terminal UI, stdin or IPC. The OS bounds unread stdout while the writer catches up.
const streams = new Set<Readable>();
const parked = new Set<Readable>();
let paused = false;

export function trackAgentOutput(stream: Readable) {
  const forget = () => {
    streams.delete(stream);
    parked.delete(stream);
    stream.off('close', forget);
    stream.off('end', forget);
  };
  streams.add(stream);
  stream.once('close', forget);
  stream.once('end', forget);
  if (paused) park(stream);
  return () => {
    // A detached driver may still need to read a graceful shutdown acknowledgement.
    const resume = parked.has(stream);
    forget();
    if (resume && !stream.destroyed) stream.resume();
  };
}

function park(stream: Readable) {
  if (stream.isPaused() || stream.destroyed) return;
  parked.add(stream);
  stream.pause();
}

export function setAgentOutputPaused(value: boolean) {
  paused = value;
  if (paused) {
    for (const stream of streams) park(stream);
  } else {
    for (const stream of parked) if (!stream.destroyed) stream.resume();
    parked.clear();
  }
}

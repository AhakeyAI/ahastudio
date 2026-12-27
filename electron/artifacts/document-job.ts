import { Worker } from 'node:worker_threads';
import type { ArtifactDescriptor } from './surface-types.js';
import type { ArtifactEvidencePacket } from './evidence-types.js';
import type { readDocument } from './document-evidence.js';

type Request = { descriptor: ArtifactDescriptor; source: Buffer; checkConversion?: boolean };
type Selection = Request & {
  workspace: ArtifactEvidencePacket['workspace'];
  selection: unknown;
  converted?: Buffer;
};
let running = 0;
export function documentJob(request: Selection, signal: AbortSignal): Promise<ArtifactEvidencePacket>;
export function documentJob(request: Request, signal: AbortSignal): ReturnType<typeof readDocument>;
export async function documentJob(request: Request | Selection, signal: AbortSignal) {
  signal.throwIfAborted();
  if (running >= 4) throw Error('文档处理繁忙，请稍后重试');
  const worker = new Worker(new URL('./document-worker.js', import.meta.url), {
    workerData: request,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  running++;
  const stop = () => {
    void worker.terminate();
  };
  const timer = setTimeout(stop, 15000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<ArtifactEvidencePacket | Awaited<ReturnType<typeof readDocument>>>(
      (resolve, reject) => {
        worker.once('message', (reply) => (reply.error ? reject(Error(reply.error)) : resolve(reply.value)));
        worker.once('error', () => reject(Error('文档解析失败')));
        worker.once('exit', () => reject(Error('文档解析已中止')));
      },
    );
  } finally {
    running--;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    stop();
  }
}

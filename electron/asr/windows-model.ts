import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const revision = '220fccc064f49a904d0db9500e4d7e50a9da2490';
const source = 'https://huggingface.co/csukuangfj/sherpa-onnx-zipformer-ctc-small-zh-int8-2025-07-16/resolve/' + revision;
const files = [
  { name: 'tokens.txt', size: 13366, hash: '6fed8c6c248516f38e7faa19404b57413e8ce259f1cbc1fa4aebc86eac32fdfd' },
  { name: 'model.int8.onnx', size: 62666860, hash: '32e5f17cc9a77d480f8d94bda97b7cc7a40965b6651b35385813f561a74129c8' },
];
const total = files.reduce((n, f) => n + f.size, 0);
type Phase = 'missing' | 'checking' | 'downloading' | 'ready' | 'failed';
export type VoiceOperation = 'check' | 'status' | 'download' | 'cancel' | 'local' | 'cloud' | 'text';
export type VoiceStatus = {
  phase: Phase; directory: string; received: number; total: number; reason: string;
  demo: boolean; id?: string; engine?: string;
};
const corrupt = '本机模型校验失败，请重新下载或使用文字。';

// Only public, pinned assets. No renderer-provided URL, path, cookies or credentials.
export class WindowsModel {
  readonly directory: string;
  private phase: Phase = 'missing';
  private reason = '';
  private received = 0;
  private verifying?: Promise<boolean>;
  private transfer?: AbortController;

  constructor(runtime: string, private request = fetch) {
    this.directory = join(runtime, 'local-asr', 'zipformer-zh-int8-20250716');
  }

  status() {
    return { directory: this.directory, phase: this.phase, reason: this.reason, received: this.received, total };
  }

  check(): Promise<boolean> {
    if (this.transfer) return Promise.resolve(false);
    if (this.verifying) return this.verifying;
    this.phase = 'checking';
    this.verifying = this.verify().then(() => {
      this.reason = '';
      this.phase = 'ready';
      return true;
    }, (e) => {
      if (e?.code === 'ENOENT' && !this.reason) this.phase = 'missing';
      else {
        this.phase = 'failed';
        this.reason ||= corrupt;
      }
      return false;
    }).finally(() => { this.verifying = undefined; });
    return this.verifying;
  }

  private async verify() {
    for (const file of files) {
      const path = join(this.directory, file.name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size !== file.size) throw Error();
      const hash = createHash('sha256');
      for await (const data of createReadStream(path)) hash.update(data);
      if (hash.digest('hex') !== file.hash) throw Error();
    }
  }

  cancel() {
    this.transfer?.abort();
  }

  download() {
    if (this.transfer || this.verifying || this.phase === 'ready') return;
    const transfer = this.transfer = new AbortController();
    this.received = 0;
    this.phase = 'downloading';
    this.reason = '';
    void this.install(transfer.signal).then(() => {
      this.phase = 'ready';
    }, (e) => {
      this.phase = 'failed';
      this.reason = transfer.signal.aborted ? '已取消下载，可重新下载或使用文字。'
        : e?.message === corrupt ? corrupt : '模型下载中断或无法保存，请检查网络和磁盘空间后重试。';
      transfer.abort();
    }).finally(() => { this.transfer = undefined; });
  }

  private async install(signal: AbortSignal) {
    await mkdir(this.directory, { recursive: true });
    for (const file of files) {
      signal.throwIfAborted();
      // Bound the allocation even for a response with no Content-Length.
      const data = Buffer.alloc(file.size);
      const read = async (start: number, end: number, retries = 2): Promise<number> => {
        let offset = start;
        const idle = new AbortController();
        const timeout = setTimeout(() => idle.abort(), 60000);
        try {
          const response = await this.request(source + '/' + file.name, {
            signal: AbortSignal.any([signal, idle.signal]),
            headers: start === 0 && end === file.size ? {} : { Range: 'bytes=' + start + '-' + (end - 1) },
          });
          if (!response.ok || !response.body) throw Error();
          if (response.status === 200 && start === 0) end = file.size;
          else if (response.headers.get('content-range') !== 'bytes ' + start + '-' + (end - 1) + '/' + file.size)
            throw Error(corrupt);
          const reader = response.body.getReader();
          for (;;) {
            const { done, value: part } = await reader.read();
            if (done) break;
            timeout.refresh();
            signal.throwIfAborted();
            if (offset + part.length > end) throw Error(corrupt);
            data.set(part, offset);
            offset += part.length;
            this.received += part.length;
          }
          if (offset !== end) throw Error(corrupt);
          return end;
        } catch (error) {
          if (signal.aborted || !retries || (error instanceof Error && error.message === corrupt)) throw error;
          this.received -= offset - start;
          return read(start, end, retries - 1);
        } finally {
          clearTimeout(timeout);
          idle.abort();
        }
      };
      // The first range also accepts servers returning the whole file.
      const chunk = 1024 * 1024;
      let offset = await read(0, Math.min(chunk, file.size));
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (offset < file.size) {
          const start = offset;
          offset += chunk;
          await read(start, Math.min(offset, file.size));
        }
      }));
      signal.throwIfAborted();
      if (createHash('sha256').update(data).digest('hex') !== file.hash) throw Error(corrupt);
      const target = join(this.directory, file.name);
      const temp = target + '.' + randomUUID() + '.part';
      try {
        await writeFile(temp, data, { flag: 'wx', signal });
        signal.throwIfAborted();
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
    }
    this.phase = 'checking';
    await this.verify().catch(() => { throw Error(corrupt); });
    signal.throwIfAborted();
  }
}

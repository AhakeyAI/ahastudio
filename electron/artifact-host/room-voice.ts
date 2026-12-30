import { windowsVoice } from '../asr/windows-voice.js';
import type { WindowsModel } from '../asr/windows-model.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { XfyunIatSession, type XfyunCredentials } from '../asr/xfyun-iat.js';
import { createWsWebSocketFactory } from '../asr/ws-transport.js';
export function openVoice(
  engine: string,
  credentials: () => XfyunCredentials | null,
  partial: (text: string) => void,
  windows?: WindowsModel,
) {
  if (engine === 'local' && windows) return windowsVoice(windows);
  if (engine === 'cloud') {
    const keys = credentials();
    if (!keys) throw Error('请先配置讯飞，仍可使用文字');
    return new XfyunIatSession(keys, 'zh', createWsWebSocketFactory());
  }
  if (engine !== 'local' || process.platform !== 'darwin') throw Error('本地语音不可用，请使用文字');
  const file = fileURLToPath(new URL('./room/local-asr', import.meta.url)).replace(
    '/app.asar/',
    '/app.asar.unpacked/',
  );
  const child = spawn(file, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '';
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      text = JSON.parse(line);
      partial(text);
    } catch {}
  });
  child.stdin.on('error', () => {});
  const done = new Promise<{ text: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve({ text }) : reject(Error('本地语音不可用'))));
  });
  done.catch(() => {});
  return {
    start: () =>
      new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      }),
    pushFloat32: (samples: Float32Array) =>
      child.stdin.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)),
    finish: () => {
      child.stdin.end();
      return done;
    },
    cancel: () => child.kill(),
  };
}

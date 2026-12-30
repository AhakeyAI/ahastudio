import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { WindowsModel } from './windows-model.js';

const worker = fileURLToPath(new URL('../artifact-host/room/windows-asr.cjs', import.meta.url))
  .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
const failure = '本机转写失败，请重新录音或使用文字。若持续失败，请检查应用安装是否完整。';
const missing = 'Windows 本机模型尚未就绪，请在「语音输入」中下载或重试，仍可使用文字。';

export function windowsVoice(model: WindowsModel) {
  const pcm = new Float32Array(16000 * 55);
  let length = 0;
  let child: ChildProcess | undefined;
  let canceled = false;
  return {
    async start() {
      if (!(await model.check())) throw Error(missing);
    },
    pushFloat32(samples: Float32Array) {
      if (length + samples.length > pcm.length || !samples.every(Number.isFinite))
        throw Error('录音过长或数据异常，请重新录音或使用文字。');
      pcm.set(samples, length);
      length += samples.length;
    },
    async finish(): Promise<{ text: string }> {
      if (length < 1600 || !pcm.subarray(0, length).some((v) => Math.abs(v) > 0.0001))
        throw Error('没有识别到有效语音，请靠近麦克风重新录音或使用文字。');
      if (!(await model.check()) || canceled) throw Error(missing);
      return new Promise((resolve, reject) => {
        const proc = child = spawn(process.execPath, [worker], {
          cwd: model.directory,
          windowsHide: true,
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
          },
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        const failed = () => reject(Error(failure));
        let response = '';
        proc.once('error', failed);
        proc.stdin.once('error', failed);
        proc.stdout.setEncoding('utf8').on('data', (part) => { response += part; });
        proc.once('close', (code) => {
          child = undefined;
          if (canceled || code !== 0) return failed();
          try {
            const { text } = JSON.parse(response);
            if (typeof text !== 'string') return failed();
            resolve({ text: text.trim() });
          } catch { failed(); }
        });
        proc.stdin.end(Buffer.from(pcm.buffer, 0, length * 4));
      });
    },
    cancel() {
      canceled = true;
      child?.kill();
      pcm.fill(0);
    },
  };
}

import { adb, run, type Source } from './native-surface.js';

// Fixed command, filtered on the device. No window names or raw input dump cross the pipe.
const geometryQuery = String.raw`wm size | sed -n 's/^.*size: \([0-9]*x[0-9]*\)$/\1/p' | tail -1; dumpsys input | sed -n 's/^ *Viewport INTERNAL: displayId=0,.*orientation=\([0-3]\),.*/\1/p'`;

export async function androidGeometry(source: Source, signal: AbortSignal, exec = run) {
  if (
    source.platform !== 'android' ||
    !/^emulator-\d{4,5}$/.test(source.id) ||
    !source.transport ||
    !/^[1-9]\d*$/.test(source.transport)
  )
    throw Error('模拟器身份无效');
  const result = await exec(
    adb,
    ['-H', '127.0.0.1', '-P', '5037', '-t', source.transport, 'shell', geometryQuery],
    signal,
  );
  const match = /^([1-9]\d{0,4})x([1-9]\d{0,4})\r?\n([0-3])$/.exec(result.toString().trim());
  if (!match) throw Error('无可靠几何信息');
  return match[1] + 'x' + match[2] + '@' + match[3];
}

export class GeometryTracker {
  geometryGeneration = 0;
  private last?: string;
  observe(value: string) {
    if (this.last !== undefined && this.last !== value) this.geometryGeneration++;
    this.last = value;
    return this.geometryGeneration;
  }
}

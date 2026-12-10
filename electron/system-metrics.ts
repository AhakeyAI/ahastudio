import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ProcessMetric } from 'electron';

export interface SystemMetricsSnapshot {
  deviceName?: string;
  task?: { taskId: string; cpuPct: number; memoryBytes: number };
  timestamp: number;
  cpuPct: number;
  cpuThreads: number;
  memPct: number;
  memUsedBytes: number;
  memTotalBytes: number;
  appProcesses: Array<{ pid: number; type: string; cpuPct: number; memoryBytes: number }>;
  gpu?: { name?: string; utilPct: number; vramUsedMb?: number; vramTotalMb?: number };
  tempC?: number;
  batteryPct?: number;
}

interface CpuCounters { idle: number; total: number; threads: number }

export function cpuCounters(cpus: os.CpuInfo[]): CpuCounters {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { idle, total, threads: cpus.length };
}

function percent(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

export function cpuUsage(current: CpuCounters, previous?: CpuCounters): number {
  if (!previous || previous.threads !== current.threads) return 0;
  const elapsed = current.total - previous.total;
  const idle = current.idle - previous.idle;
  return elapsed > 0 && idle >= 0 ? percent((elapsed - idle) * 100 / elapsed) : 0;
}

export function parseMemAvailable(text: string): number | undefined {
  const match = /^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*\r?$/m.exec(text);
  const bytes = match ? Number(match[1]) * 1024 : undefined;
  return bytes !== undefined && Number.isSafeInteger(bytes) ? bytes : undefined;
}

export function memoryUsage(total: number, free: number, meminfo?: string) {
  const available = meminfo === undefined ? undefined : parseMemAvailable(meminfo);
  const used = total - Math.min(total, Math.max(0, available !== undefined && available <= total ? available : free));
  return { memPct: total > 0 ? percent(used * 100 / total) : 0, memUsedBytes: used, memTotalBytes: total };
}

function numeric(text: string | undefined): number | undefined {
  if (!text?.trim()) return;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

type GpuMetrics = NonNullable<SystemMetricsSnapshot['gpu']>;
export function parseNvidiaSmi(text: string): GpuMetrics | undefined {
  let busiest: GpuMetrics | undefined;
  for (const line of text.split(/\r?\n/)) {
    const fields = /^(.+),([^,]*),([^,]*),([^,]*)$/.exec(line);
    if (!fields) continue;
    const name = fields[1]!.trim().replace(/^"(.*)"$/, '$1');
    const utilPct = numeric(fields[2]);
    const used = numeric(fields[3]);
    const total = numeric(fields[4]);
    if (utilPct === undefined || utilPct < 0 || utilPct > 100 || (busiest && utilPct <= busiest.utilPct)) continue;
    busiest = {
      ...(name ? { name } : {}),
      utilPct,
      ...(used !== undefined && used >= 0 ? { vramUsedMb: used } : {}),
      ...(total !== undefined && total > 0 ? { vramTotalMb: total } : {}),
    };
  }
  return busiest;
}

const runFile = promisify(execFile);

export async function sampleProcessTree(pid: number | undefined, signal: AbortSignal) {
  if (!pid || signal.aborted) return;
  const windows = process.platform === 'win32';
  const binary = windows ? join(process.env.SystemRoot ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps';
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ForEach-Object { '{0} {1} {2} {3}' -f $_.IDProcess,$_.CreatingProcessID,$_.PercentProcessorTime,$_.WorkingSet }"]
    : ['-axo', 'pid=,ppid=,pcpu=,rss='];
  try {
    const { stdout } = await runFile(binary, args, {
      timeout: 3200, maxBuffer: 384 * 1024, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' }, signal,
    });
    const rows = stdout.trim().split(/\r?\n/).map(line =>
      line.trim().split(/\s+/).map(Number));
    const children = new Map<number, number[][]>();
    for (const row of rows) {
      if (row.length !== 4 || !row.every(Number.isFinite)) continue;
      const group = children.get(row[1]!) ?? [];
      group.push(row);
      children.set(row[1]!, group);
    }
    const root = rows.find(row => row[0] === pid && row.length === 4 && row.every(Number.isFinite));
    if (!root || signal.aborted) return;
    const queue = [root];
    const seen = new Set<number>();
    let cpuPct = 0;
    let memoryBytes = 0;
    for (const [id, , cpu, memory] of queue) {
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      cpuPct += Math.max(0, cpu ?? 0);
      memoryBytes += Math.max(0, memory ?? 0) * (windows ? 1 : 1024);
      queue.push(...(children.get(id) ?? []));
    }
    return { cpuPct, memoryBytes };
  } catch { /* The process may have exited or the platform counter may be unavailable. */ }
}

async function findNvidiaSmi(): Promise<string | undefined> {
  const baseDirs = (process.env.PATH ?? '').split(delimiter);
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) baseDirs.unshift(join(process.env.SystemRoot, 'System32'));
    const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles;
    if (programFiles) baseDirs.unshift(join(programFiles, 'NVIDIA Corporation', 'NVSMI'));
  }
  const binary = process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi';
  for (const dir of new Set(baseDirs.map(value => value.replace(/^"(.*)"$/, '$1')))) {
    if (!isAbsolute(dir)) continue;
    const filename = join(dir, binary);
    try {
      await access(filename, constants.X_OK);
      return filename;
    } catch { /* Optional executable. */ }
  }
}

export async function readNvidiaGpu(
  executable: string | undefined,
  signal?: AbortSignal,
  run: (file: string, args: string[], options: { timeout: number; maxBuffer: number; windowsHide: boolean;
    encoding: 'utf8'; signal?: AbortSignal }) => Promise<{ stdout: string }> = runFile,
): Promise<GpuMetrics | undefined> {
  if (!executable || signal?.aborted) return;
  try {
    const { stdout } = await run(executable, [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ], { timeout: 1500, maxBuffer: 32 * 1024, windowsHide: true, encoding: 'utf8', signal });
    if (!signal?.aborted) return parseNvidiaSmi(stdout);
  } catch { /* Optional metric. */ }
}

function readText(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(() => undefined);
}

interface LinuxSensors { temperatures: string[]; batteries: string[] }

async function discoverLinuxSensors(): Promise<LinuxSensors> {
  const thermal = '/sys/class/thermal';
  const power = '/sys/class/power_supply';
  const [zones, supplies] = await Promise.all([readdir(thermal).catch(() => []), readdir(power).catch(() => [])]);
  const [temperatures, batteries] = await Promise.all([
    Promise.all(zones.filter(name => /^thermal_zone\d+$/.test(name)).sort().map(async name => {
      const dir = join(thermal, name);
      const type = await readText(join(dir, 'type'));
      return { path: join(dir, 'temp'), preferred: /cpu|soc|thermal.*core|(?:big|little)core|pkg/i.test(type ?? '') };
    })),
    Promise.all(supplies.sort().map(async name => {
      const dir = join(power, name);
      const isBattery = /^BAT/i.test(name) || (await readText(join(dir, 'type')))?.trim() === 'Battery';
      return isBattery ? join(dir, 'capacity') : undefined;
    })),
  ]);
  return {
    temperatures: temperatures.sort((a, b) => Number(b.preferred) - Number(a.preferred)).map(zone => zone.path),
    batteries: batteries.filter(path => path !== undefined),
  };
}

async function readSensor(paths: string[], min: number, max: number, scale = 1): Promise<number | undefined> {
  for (const path of paths) {
    const value = numeric(await readText(path));
    if (value !== undefined && value >= min * scale && value <= max * scale) return value / scale;
  }
}

export class SystemMetricsSampler {
  private previousCpu?: CpuCounters;
  private sensors?: Promise<LinuxSensors>;
  private readonly nvidia = findNvidiaSmi();
  private gpu?: GpuMetrics;
  private gpuUnavailable = false;
  private lastGpuQuery = -Infinity;

  constructor(private readonly getAppMetrics: () => ProcessMetric[]) {}

  resetCpu(): void { this.previousCpu = undefined; }

  private async gpuMetrics(detailActive: boolean, signal: AbortSignal): Promise<GpuMetrics | undefined> {
    if (this.gpuUnavailable || signal.aborted) return;
    const now = performance.now();
    const interval = detailActive ? 4000 : 10000;
    if (now - this.lastGpuQuery < interval) return this.gpu;
    this.lastGpuQuery = now;
    const executable = await this.nvidia;
    const gpu = await readNvidiaGpu(executable, signal);
    if (!signal.aborted) {
      this.gpu = gpu;
      this.gpuUnavailable = executable === undefined;
    }
    return gpu;
  }

  async sample(detailActive: boolean, signal: AbortSignal): Promise<SystemMetricsSnapshot> {
    const timestamp = Date.now();
    const cpu = cpuCounters(os.cpus());
    const cpuPct = cpuUsage(cpu, this.previousCpu);
    this.previousCpu = cpu;
    const total = os.totalmem();
    const free = os.freemem();
    const appProcesses = (detailActive ? this.getAppMetrics() : []).map(({ pid, type, cpu, memory }) => ({
      pid, type, cpuPct: Math.max(0, cpu.percentCPUUsage), memoryBytes: memory.workingSetSize * 1024,
    }));
    const linux = process.platform === 'linux';
    if (linux) this.sensors ??= discoverLinuxSensors();
    const [meminfo, gpu, sensors] = await Promise.all([
      linux ? readText('/proc/meminfo') : undefined,
      this.gpuMetrics(detailActive, signal),
      this.sensors,
    ]);
    const [tempC, batteryPct] = sensors && !signal.aborted ? await Promise.all([
      readSensor(sensors.temperatures, -40, 150, 1000),
      readSensor(sensors.batteries, 0, 100),
    ]) : [];
    return {
      timestamp, cpuPct, cpuThreads: cpu.threads,
      ...memoryUsage(total, free, meminfo),
      appProcesses,
      ...(gpu && { gpu }),
      ...(tempC !== undefined && { tempC }),
      ...(batteryPct !== undefined && { batteryPct }),
    };
  }
}

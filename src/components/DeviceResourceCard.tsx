import { BatteryMedium, Thermometer } from 'lucide-react';
import type { DeviceMetricsSnapshot } from '../../electron/collaboration/protocol';

type SamplePoint = Pick<DeviceMetricsSnapshot, 'cpuPct' | 'memPct'>;
export type DeviceMetricsHistory = { snapshot: DeviceMetricsSnapshot; points: SamplePoint[] };

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function loadTone(value: number | undefined) {
  if (value === undefined) return 'idle';
  if (value >= 85) return 'critical';
  return value >= 70 ? 'warning' : 'normal';
}

function percentage(value: number | undefined) {
  return value === undefined ? '—' : Math.round(value) + '%';
}

function Sparkline({ values }: { values: number[] }) {
  const samples = values.length === 1 ? [values[0], values[0]] : values;
  const line = samples.map((value, index) => {
    const x = 1 + index * 118 / (samples.length - 1);
    const y = 28 - value * 26 / 100;
    return (index === 0 ? 'M' : 'L') + x + ',' + y;
  }).join(' ');

  return (
    <svg className="system-resource-sparkline" viewBox="0 0 120 30" aria-hidden="true">
      <path d={line + ' L119,30 L1,30 Z'} fill="currentColor" opacity="0.14" />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function LoadCard({ label, value, values, detail }: {
  label: string;
  value: number;
  values: number[];
  detail: string;
}) {
  return (
    <div className="system-resource-card" data-load-tone={loadTone(value)}>
      <div className="system-resource-row">
        <span>{label}</span>
        <strong className="system-resource-load">{percentage(value)}</strong>
      </div>
      <Sparkline values={values} />
      <small>{detail}</small>
    </div>
  );
}

function MetricBar({ label, value }: { label: string; value: number }) {
  return (
    <div className="system-resource-track" role="progressbar" aria-label={label}
      aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: value + '%' }} />
    </div>
  );
}

function ResourceDetails({ snapshot, points, targetId }: DeviceMetricsHistory & { targetId?: string }) {
  const { cpuPct, cpuThreads, memPct, memUsedBytes, memTotalBytes, gpu, tempC, batteryPct } = snapshot;
  const task = snapshot.task?.taskId === targetId ? snapshot.task : undefined;

  return (
    <>
      <div className="system-resource-grid">
        <LoadCard label="CPU" value={cpuPct} values={points.map(point => point.cpuPct)} detail={cpuThreads + ' 线程'} />
        <LoadCard label="内存 RAM" value={memPct} values={points.map(point => point.memPct)}
          detail={(memUsedBytes / GB).toFixed(1) + ' / ' + (memTotalBytes / GB).toFixed(1) + ' GB'} />
      </div>
      {gpu && (
        <div className="system-resource-card" data-load-tone={loadTone(gpu.utilPct)}>
          <div className="system-resource-row">
            <span className="system-resource-truncate" title={gpu.name}>{gpu.name ? 'GPU · ' + gpu.name : 'GPU'}</span>
            <strong className="system-resource-load">{percentage(gpu.utilPct)}</strong>
          </div>
          <MetricBar label="GPU 利用率" value={gpu.utilPct} />
          {gpu.vramUsedMb !== undefined && (
            <small>显存 {gpu.vramUsedMb.toLocaleString()}{gpu.vramTotalMb !== undefined
              ? ' / ' + gpu.vramTotalMb.toLocaleString() : ''} MB</small>
          )}
        </div>
      )}
      {(tempC !== undefined || batteryPct !== undefined) && (
        <div className="system-resource-card system-resource-sensors">
          {tempC !== undefined && <span><Thermometer size={14} aria-hidden="true" /> 温度 <strong>{Math.round(tempC)}°C</strong></span>}
          {batteryPct !== undefined && (
            <div className="system-resource-battery">
              <span><BatteryMedium size={15} aria-hidden="true" /> 电量 <strong>{percentage(batteryPct)}</strong></span>
              <MetricBar label="电池电量" value={batteryPct} />
            </div>
          )}
        </div>
      )}
      {task && <div className="system-resource-row">
        <span>智能体进程树</span><span>{task.cpuPct.toFixed(1)}% · {Math.round(task.memoryBytes / MB)} MB</span>
      </div>}
    </>
  );
}


export function DeviceResourceCard({ name, badge, ended, unsupported, history, expanded, onExpanded, targetId }: {
  name: string; badge: string; ended: boolean; unsupported: boolean; history?: DeviceMetricsHistory;
  expanded: boolean; onExpanded(value: boolean): void; targetId?: string;
}) {
  const snapshot = history?.snapshot;
  const loads = [['CPU', snapshot?.cpuPct], ['内存', snapshot?.memPct]] as const;
  return <section className="device-resource-card" data-ended={ended} aria-label="运行设备">
    <div className="system-resource-row">
      <strong>运行设备</strong><span className="device-resource-badge">{ended ? '已结束' : badge}</span>
      {!ended && <button type="button" aria-expanded={expanded} onClick={() => onExpanded(!expanded)}>
        详情 {expanded ? '▴' : '▾'}
      </button>}
    </div>
    <div className="system-resource-truncate" title={name}>{name}</div>
    {(!ended || snapshot) && loads.map(([label, value]) => (
      <div className="device-resource-load" key={label} data-load-tone={loadTone(value)}>
        <span>{label}</span><MetricBar label={label} value={value ?? 0} /><span>{percentage(value)}</span>
      </div>
    ))}
    {!ended && unsupported && <small>对端未上报资源</small>}
    {!ended && expanded && history && <ResourceDetails {...history} targetId={targetId} />}
  </section>;
}

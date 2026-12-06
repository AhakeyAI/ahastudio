import { useEffect, useId, useRef, useState } from 'react';
import { BatteryMedium, Thermometer } from 'lucide-react';
import type { SystemMetricsSnapshot } from '../types';

type SamplePoint = Pick<SystemMetricsSnapshot, 'cpuPct' | 'memPct'>;
type History = { snapshot: SystemMetricsSnapshot; points: SamplePoint[] };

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

function ResourceDetails({ snapshot, points }: History) {
  const { cpuPct, cpuThreads, memPct, memUsedBytes, memTotalBytes, gpu, tempC, batteryPct } = snapshot;
  const processes = [...snapshot.appProcesses].sort((a, b) =>
    b.cpuPct - a.cpuPct || b.memoryBytes - a.memoryBytes).slice(0, 5);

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
      {processes.length > 0 && (
        <section aria-label="应用进程占用">
          <div className="system-resource-row system-resource-process-label"><span>AhaStation 进程</span><span>CPU / 内存</span></div>
          <ul className="system-resource-processes">
            {processes.map(process => (
              <li className="system-resource-row" key={process.pid}>
                <span className="system-resource-truncate">{process.type} <small>#{process.pid}</small></span>
                <span>{process.cpuPct.toFixed(1)}% · {Math.round(process.memoryBytes / MB)} MB</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function SystemResourceMonitor() {
  const api = window.vibeMeet?.systemMetrics;
  const popoverId = useId();
  const titleId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<History>();

  useEffect(() => {
    const popover = panel.current;
    if (!api || !popover) return;

    const movePanel = () => {
      const bounds = button.current?.getBoundingClientRect();
      if (!bounds) return;
      popover.style.setProperty('--system-monitor-top', bounds.bottom + 8 + 'px');
      popover.style.setProperty('--system-monitor-right', window.innerWidth - bounds.right + 'px');
    };

    const onToggle = (event: ToggleEvent) => {
      const expanded = event.newState === 'open';
      if (expanded) movePanel();
      setOpen(expanded);
      void api.setDetailActive(expanded).catch(() => {});
    };

    const unsubscribe = api.onUpdate(snapshot => {
      setHistory(previous => ({
        snapshot,
        points: [...(previous?.points.slice(-19) ?? []), { cpuPct: snapshot.cpuPct, memPct: snapshot.memPct }],
      }));
    });
    popover.addEventListener('beforetoggle', onToggle);
    window.addEventListener('resize', movePanel);
    void api.setSubscribed(true).catch(() => {});
    return () => {
      unsubscribe();
      popover.removeEventListener('beforetoggle', onToggle);
      window.removeEventListener('resize', movePanel);
      void api.setSubscribed(false).catch(() => {});
    };
  }, [api]);

  if (!api) return null;
  const snapshot = history?.snapshot;
  const load = snapshot ? Math.max(snapshot.cpuPct, snapshot.memPct, snapshot.gpu?.utilPct ?? 0) : undefined;
  const gpu = snapshot?.gpu;
  const tempC = snapshot?.tempC;
  const battery = snapshot?.batteryPct;
  const label = snapshot ? '本机硬件资源，CPU ' + percentage(snapshot.cpuPct) + '，内存 ' + percentage(snapshot.memPct)
    : '本机硬件资源';

  return (
    <div className="system-resource-monitor">
      <button type="button" ref={button} className="system-resource-pill"
        {...{ popovertarget: popoverId }}
        data-load-tone={loadTone(load)} aria-label={label} aria-expanded={open} aria-controls={popoverId} title={label}>
        <span className="system-resource-dot" aria-hidden="true" />
        <span className="system-resource-base" aria-hidden="true">
          <span>CPU <strong data-load-tone={loadTone(snapshot?.cpuPct)}>{percentage(snapshot?.cpuPct)}</strong></span>
          <span className="system-resource-delimiter">·</span>
          <span>MEM <strong data-load-tone={loadTone(snapshot?.memPct)}>{percentage(snapshot?.memPct)}</strong></span>
        </span>
        {gpu && gpu.utilPct >= 15 && (
          <span className="system-resource-extra" aria-hidden="true">
            <span className="system-resource-delimiter">·</span> GPU <strong data-load-tone={loadTone(gpu.utilPct)}>{percentage(gpu.utilPct)}</strong>
          </span>
        )}
        {(tempC !== undefined || battery !== undefined) && (
          <span className="system-resource-extra" aria-hidden="true">
            <span className="system-resource-delimiter">·</span>
            {tempC !== undefined && <span>{Math.round(tempC)}°C</span>}
            {battery !== undefined && <span><BatteryMedium size={13} /> {percentage(battery)}</span>}
          </span>
        )}
      </button>
      <div id={popoverId} ref={panel} className="system-resource-popover" {...{ popover: 'auto' }}
        role="region" aria-labelledby={titleId}>
        <header className="system-resource-row">
          <h2 id={titleId}>本机资源</h2>
          <span>每 2 秒更新</span>
        </header>
        {history ? <ResourceDetails {...history} /> : <span>正在等待采样…</span>}
      </div>
    </div>
  );
}

import { Clock3, Monitor, Smartphone, Square, Tablet } from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import type { BrowserPageState } from '../../types';
import { Button } from '../ui/Button';
import './agent-verification.css';

const devices = {
  mobile: { label: '手机 390 × 844', icon: Smartphone },
  tablet: { label: '平板 768 × 1024', icon: Tablet },
  desktop: { label: '桌面 1440 × 900', icon: Monitor },
};

function TimeLeft({ expires }: { expires: number }) {
  const now = useSharedNow(1000);
  const seconds = Math.min(600, Math.max(0, Math.ceil((expires - now) / 1000)));
  const clock = [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return (
    <span
      className="av-time tnum"
      role="timer"
      aria-label="验证剩余时间"
      title={'最晚结束时间 ' + new Date(expires).toLocaleTimeString()}
    >
      <Clock3 size={13} aria-hidden="true" />
      {clock}
    </span>
  );
}

export function AgentVerification({
  status,
  title,
  stop,
}: {
  status: NonNullable<BrowserPageState['verification']>;
  title: string;
  stop: () => void;
}) {
  const device = devices[status.device as keyof typeof devices];
  return (
    <div className="ab-agent av-live" data-opened={status.opened}>
      <div className="av-live-head">
        <span className="av-status" role="status" title={title}>
          <i aria-hidden="true" />
          {status.opened ? '隔离验证中' : '正在打开隔离页'}
        </span>
        <span className="av-target" title={title}>
          {title}
        </span>
        <TimeLeft expires={status.expires} />
        <Button className="av-stop" size="sm" variant="outline" onClick={stop}>
          <Square size={10} fill="currentColor" aria-hidden="true" />
          停止验证
        </Button>
      </div>
      <div className="av-live-meta">
        <span className="av-action tnum">
          {status.last} · {status.count} / 80 次
        </span>
        {device && (
          <span className="av-device tnum">
            <device.icon size={13} aria-hidden="true" />
            {device.label}
          </span>
        )}
      </div>
    </div>
  );
}

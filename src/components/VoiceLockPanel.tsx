// VoiceLockPanel — settings UI for the "only listen to me" gate.
//
// State machine:
//   idle (not enrolled) → recording → idle (enrolled)
//   idle (enrolled) → toggle on/off, re-record, clear
//   recording → cancel → idle (previous enrollment preserved)

import { useSharedNow } from '../hooks/useSharedNow';
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings/SettingsLayout';
import { Badge, Button } from './ui';

interface EnrollmentProgress {
  targetSeconds: number;
  capturedSeconds: number;
  segments: number;
}

// Transient feedback after the user finishes (or aborts) an enrollment run.
// `saved` — voice print persisted, gate is now active.
// `tooShort` — stop pressed before enough clean speech accumulated, nothing saved.
// `cancelled` — stop pressed with no captured samples at all.
export type EnrollmentToast = 'saved' | 'tooShort' | 'cancelled' | null;

interface VoiceLockPanelProps {
  enabled: boolean;
  enrolledAt: number | null;
  modelMatches: boolean;
  // null when not currently recording.
  enrollment: EnrollmentProgress | null;
  // UI hint: shown briefly after the gate drops a non-matching segment.
  recentlyRejected: boolean;
  // UI hint: result of the last enrollment run (auto-finalize or stop).
  enrollmentToast: EnrollmentToast;
  onToggleEnabled: () => void;
  onStartEnroll: () => void;
  onCancelEnroll: () => void;
  onClearEnrollment: () => void;
}

function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  return `${days} 天前`;
}

export function VoiceLockPanel({
  enabled,
  enrolledAt,
  modelMatches,
  enrollment,
  recentlyRejected,
  enrollmentToast,
  onToggleEnabled,
  onStartEnroll,
  onCancelEnroll,
  onClearEnrollment,
}: VoiceLockPanelProps) {
  const enrolled = enrolledAt != null && modelMatches;
  // Shared visibility-gated 30s clock keeps the relative time fresh while visible.
  useSharedNow(30_000, enrolled);

  if (enrollment) {
    const pct = Math.min(100, (enrollment.capturedSeconds / enrollment.targetSeconds) * 100);
    const waiting = enrollment.segments === 0 && enrollment.capturedSeconds === 0;
    return (
      <SettingsGroup title="声纹锁" settingId="voice-lock">
        <SettingsRow
          title={waiting ? '等待麦克风启动…' : '正在录入声纹…'}
          description={waiting
            ? `对着麦克风说话即可开始，共需 ${enrollment.targetSeconds} 秒清晰语音。`
            : `已采集 ${enrollment.capturedSeconds.toFixed(1)} / ${enrollment.targetSeconds} 秒，共 ${enrollment.segments} 段。停止后已采集的样本会丢弃。`}
        >
          <Button variant="outline" size="sm" onClick={onCancelEnroll}>停止</Button>
        </SettingsRow>
        <div
          className="settings-progress"
          role="progressbar"
          aria-label="声纹录入进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
        >
          <i style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
      </SettingsGroup>
    );
  }

  const hint = !enrolled
    ? enrolledAt != null ? '识别模型已更换，需要重新录入声纹。' : '先录入声纹，才能开启。'
    : `${enabled ? '只转写你的声音，其他人的声音会被忽略。' : '开启后只转写你的声音。'}声纹录入于${formatRelative(enrolledAt!)}。`;
  return (
    <SettingsGroup title="声纹锁" settingId="voice-lock">
      <SettingsSwitchRow
        title="只识别我的声音"
        description={hint}
        checked={enabled}
        disabled={!enrolled}
        onCheckedChange={onToggleEnabled}
      />
      <SettingsRow
        title="声纹"
        description={enrollmentToast === 'tooShort' ? '录音不足 2 秒，没有保存。' : '约需 8 秒清晰语音。'}
      >
        {recentlyRejected && <Badge tone="warning">刚忽略了其他人的声音</Badge>}
        {enrollmentToast === 'saved' && <Badge tone="success">已保存</Badge>}
        {enrollmentToast === 'cancelled' && <Badge>已取消</Badge>}
        {enrolled && <Button variant="ghost" size="sm" onClick={onClearEnrollment}>清除</Button>}
        <Button variant="outline" size="sm" onClick={onStartEnroll}>{enrolled ? '重新录入' : '录入声纹'}</Button>
      </SettingsRow>
    </SettingsGroup>
  );
}

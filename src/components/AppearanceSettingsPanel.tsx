import { Monitor, Moon, RotateCcw, Sun } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useHandheldMode } from '../lib/handheld-mode';
import { terminalSessionStore } from '../lib/terminal-session-store';
import type { TerminalAppearancePreference } from '../lib/terminal-appearance';
import {
  hasOverrides,
  isFullHexColor,
  resolveSeeds,
  SEED_KEYS,
  SEED_LABELS,
  VISUAL_PRESETS,
  visualStyleStore,
  type SeedKey,
  type VisualAppearance,
} from '../lib/visual-style';
import { Button, Input } from './ui';

const APPEARANCE_OPTIONS: ReadonlyArray<{
  value: TerminalAppearancePreference;
  label: string;
  Icon: typeof Monitor;
}> = [
  { value: 'system', label: '跟随系统', Icon: Monitor },
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
];

export function AppearanceSettingsPanel() {
  const preference = useSyncExternalStore(
    terminalSessionStore.subscribeAppearance,
    terminalSessionStore.getAppearancePreference,
  );
  const appearance = useSyncExternalStore(
    terminalSessionStore.subscribeAppearance,
    terminalSessionStore.getAppearance,
  );
  const handheld = useHandheldMode();

  return (
    <div className="settings-panel">
      <div className="settings-panel-heading">
        <h2>外观</h2>
        <p>控制应用界面和不同屏幕下的布局方式。</p>
      </div>

      <section className="settings-card">
        <div className="settings-row">
          <div>
            <h3>界面与终端主题</h3>
            <p>当前生效：{appearance === 'dark' ? '深色' : '浅色'}</p>
          </div>
          <div className="settings-segmented" role="group" aria-label="界面与终端主题">
            {APPEARANCE_OPTIONS.map(({ value, label, Icon }) => (
              <button
                key={value}
                type="button"
                aria-pressed={preference === value}
                className={preference === value ? 'is-active' : undefined}
                onClick={() => terminalSessionStore.setAppearance(value)}
              >
                <Icon size={14} aria-hidden />
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>

      <VisualStyleCard appearance={appearance === 'dark' ? 'dark' : 'light'} />
      <section className="settings-card">
        <div className="settings-row">
          <div>
            <h3>布局模式</h3>
            <p>自动模式会在触屏且屏幕宽度不超过 1300px 时使用掌机布局。</p>
          </div>
          <div className="settings-segmented" role="group" aria-label="布局模式">
            {([
              ['auto', '自动'],
              ['handheld', '掌机'],
              ['desktop', '桌面'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={handheld.override === value}
                className={handheld.override === value ? 'is-active' : undefined}
                onClick={() => handheld.setOverride(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

const SEED_HINTS: Record<SeedKey, string> = {
  accent: '按钮、选中态与链接',
  bg: '窗口、终端与面板底色',
  fg: '正文与终端前景',
  userBubble: '对话中你的消息气泡',
};

function VisualStyleCard({ appearance: activeAppearance }: { appearance: VisualAppearance }) {
  const style = useSyncExternalStore(visualStyleStore.subscribe, visualStyleStore.getState);
  const [editing, setEditing] = useState<VisualAppearance>(activeAppearance);
  const [drafts, setDrafts] = useState<Partial<Record<SeedKey, string>>>({});
  const [errors, setErrors] = useState<Partial<Record<SeedKey, string>>>({});
  const seeds = resolveSeeds(style, editing);

  useEffect(() => setEditing(activeAppearance), [activeAppearance]);
  // Drafts belong to one appearance/preset; drop them whenever the source of truth changes.
  useEffect(() => {
    setDrafts({});
    setErrors({});
  }, [editing, style.preset]);

  const commitSeed = (key: SeedKey, value: string) => {
    const error = visualStyleStore.setSeed(editing, key, value);
    setErrors((prev) => ({ ...prev, [key]: error ?? undefined }));
    if (!error) setDrafts((prev) => ({ ...prev, [key]: undefined }));
  };

  return (
    <section className="settings-card">
      <div className="settings-heading-with-action settings-card-title">
        <div>
          <h3>视觉风格</h3>
          <p>选择一套预设，再按需调整 4 个种子色；其余颜色会自动推导，终端同步生效。</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!hasOverrides(style)}
          onClick={() => {
            visualStyleStore.resetToPresetDefaults();
            setDrafts({});
            setErrors({});
          }}
        >
          <RotateCcw size={13} aria-hidden />
          恢复预设默认
        </Button>
      </div>

      <div className="settings-preset-grid" role="radiogroup" aria-label="视觉风格预设">
        {Object.values(VISUAL_PRESETS).map((preset) => {
          const sample = preset.seeds[editing];
          const active = style.preset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={active ? 'settings-preset is-active' : 'settings-preset'}
              onClick={() => visualStyleStore.setPreset(preset.id)}
            >
              <span className="settings-preset-swatches" aria-hidden>
                {SEED_KEYS.map((key) => (
                  <i key={key} style={{ background: sample[key] }} />
                ))}
              </span>
              <span className="settings-preset-name">{preset.label}</span>
              <span className="settings-preset-desc">{preset.description}</span>
            </button>
          );
        })}
      </div>

      <div className="settings-row settings-seed-heading">
        <h3>种子色</h3>
        <div className="settings-segmented" role="group" aria-label="编辑哪套配色">
          {(['light', 'dark'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={editing === value}
              className={editing === value ? 'is-active' : undefined}
              onClick={() => setEditing(value)}
            >
              {value === 'light' ? <Sun size={13} aria-hidden /> : <Moon size={13} aria-hidden />}
              {value === 'light' ? '浅色' : '深色'}
              {value === activeAppearance ? '（当前）' : ''}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-seed-list">
        {SEED_KEYS.map((key) => {
          const inputId = `seed-${editing}-${key}`;
          const draft = drafts[key];
          const error = errors[key];
          return (
            <div key={key} className="settings-seed-row">
              <label className="settings-seed-label" htmlFor={inputId}>
                {SEED_LABELS[key]}
                <small>{SEED_HINTS[key]}</small>
              </label>
              <input
                type="color"
                className="settings-seed-picker"
                aria-label={`${SEED_LABELS[key]}取色器`}
                value={seeds[key].toLowerCase()}
                onChange={(event) => commitSeed(key, event.target.value)}
              />
              <Input
                id={inputId}
                size="sm"
                className="settings-seed-hex"
                spellCheck={false}
                autoComplete="off"
                maxLength={7}
                value={draft ?? seeds[key]}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${inputId}-error` : undefined}
                onChange={(event) => {
                  const value = event.target.value;
                  setDrafts((prev) => ({ ...prev, [key]: value }));
                  if (error) setErrors((prev) => ({ ...prev, [key]: undefined }));
                  // Preview only complete #RRGGBB while typing; a prefix like #1E1 is also valid
                  // #RGB, so short forms are expanded on blur / Enter and the draft stays as typed.
                  if (isFullHexColor(value)) visualStyleStore.setSeed(editing, key, value);
                }}
                onBlur={() => {
                  if (draft !== undefined) commitSeed(key, draft);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && draft !== undefined) commitSeed(key, draft);
                }}
              />
              {error && (
                <p className="settings-seed-error" id={`${inputId}-error`} role="alert">
                  {error}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

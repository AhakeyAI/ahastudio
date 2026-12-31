import { Moon, RotateCcw, Sun } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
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
import { SettingsGroup, SettingsPage, SettingsRow } from './settings/SettingsLayout';
import { Button, Input, Segmented } from './ui';

const APPEARANCE_OPTIONS: ReadonlyArray<{ value: TerminalAppearancePreference; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const LAYOUT_OPTIONS = [
  { value: 'auto', label: '自动' },
  { value: 'handheld', label: '掌机' },
  { value: 'desktop', label: '桌面' },
] as const;

const SEED_HINTS: Record<SeedKey, string> = {
  accent: '按钮、选中项和链接',
  bg: '窗口、终端和面板底色',
  fg: '正文和终端前景',
  userBubble: '对话中你的消息气泡',
};

type Seeds = Record<SeedKey, string>;

/** A small drawing of the app in one set of seed colors. */
function MiniApp({ seeds }: { seeds: Seeds }) {
  const style = {
    '--mini-bg': seeds.bg, '--mini-fg': seeds.fg, '--mini-accent': seeds.accent, '--mini-bubble': seeds.userBubble,
  } as CSSProperties;
  return (
    <span className="settings-mini" style={style}>
      <span className="settings-mini-side"><i /><i /><i /></span>
      <span className="settings-mini-main"><b /><i /><i /><u /></span>
    </span>
  );
}

export function AppearanceSettingsPanel() {
  const preference = useSyncExternalStore(
    terminalSessionStore.subscribeAppearance,
    terminalSessionStore.getAppearancePreference,
  );
  const appearance = useSyncExternalStore(
    terminalSessionStore.subscribeAppearance,
    terminalSessionStore.getAppearance,
  );
  const style = useSyncExternalStore(visualStyleStore.subscribe, visualStyleStore.getState);
  const handheld = useHandheldMode();
  const active: VisualAppearance = appearance === 'dark' ? 'dark' : 'light';
  const light = resolveSeeds(style, 'light');
  const dark = resolveSeeds(style, 'dark');

  return (
    <SettingsPage title="外观" description="界面和终端共用同一套主题。">
      <SettingsGroup title="主题" settingId="theme" bare>
        <div className="settings-choice-grid" role="radiogroup" aria-label="界面与终端主题">
          {APPEARANCE_OPTIONS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={preference === value}
              className="settings-choice"
              onClick={() => terminalSessionStore.setAppearance(value)}
            >
              <span className="settings-choice-preview" aria-hidden="true">
                {value !== 'dark' && <MiniApp seeds={light} />}
                {value !== 'light' && <MiniApp seeds={dark} />}
              </span>
              <span className="settings-choice-label">{label}</span>
            </button>
          ))}
        </div>
      </SettingsGroup>

      <SettingsGroup title="配色预设" settingId="visual-style" bare>
        <div className="settings-choice-grid" role="radiogroup" aria-label="配色预设">
          {Object.values(VISUAL_PRESETS).map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={style.preset === preset.id}
              className="settings-choice"
              onClick={() => visualStyleStore.setPreset(preset.id)}
            >
              <span className="settings-choice-preview" aria-hidden="true"><MiniApp seeds={preset.seeds[active]} /></span>
              <span className="settings-choice-label">{preset.label}</span>
              <span className="settings-choice-desc">{preset.description}</span>
            </button>
          ))}
        </div>
      </SettingsGroup>

      <CustomColors appearance={active} />

      <SettingsGroup title="布局">
        <SettingsRow
          settingId="layout-mode"
          title="布局模式"
          description="自动模式会在触屏且屏幕宽度不超过 1300px 时使用掌机布局。"
        >
          <Segmented aria-label="布局模式" value={handheld.override} options={LAYOUT_OPTIONS} onValueChange={handheld.setOverride} />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

function CustomColors({ appearance: activeAppearance }: { appearance: VisualAppearance }) {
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
    <SettingsGroup
      title="自定义颜色"
      settingId="custom-colors"
      description="只需调整 4 个颜色，其余会自动推导，终端同步生效。"
      actions={(
        <>
          {hasOverrides(style) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                visualStyleStore.resetToPresetDefaults();
                setDrafts({});
                setErrors({});
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              恢复预设
            </Button>
          )}
          <Segmented
            aria-label="编辑哪套配色"
            value={editing}
            options={[
              { value: 'light', label: <><Sun size={13} aria-hidden="true" />浅色</> },
              { value: 'dark', label: <><Moon size={13} aria-hidden="true" />深色</> },
            ]}
            onValueChange={setEditing}
          />
        </>
      )}
    >
      {SEED_KEYS.map((key) => {
        const inputId = `seed-${editing}-${key}`;
        const draft = drafts[key];
        const error = errors[key];
        return (
          <SettingsRow key={key} title={SEED_LABELS[key]} description={SEED_HINTS[key]} htmlFor={inputId} error={error}>
            <input
              type="color"
              className="settings-seed-picker"
              aria-label={`${SEED_LABELS[key]}取色器`}
              value={seeds[key].toLowerCase()}
              onChange={(event) => commitSeed(key, event.target.value)}
            />
            <Input
              id={inputId}
              className="settings-seed-hex"
              spellCheck={false}
              autoComplete="off"
              maxLength={7}
              value={draft ?? seeds[key]}
              aria-invalid={error ? true : undefined}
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
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );
}

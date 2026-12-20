// Visual style: named seed presets plus per-appearance overrides of the four tokens.css seeds
// (accent / bg / fg / user bubble). Everything else in tokens.css derives from these seeds.

export type VisualAppearance = 'light' | 'dark';
export type VisualPresetId = 'catppuccin' | 'orca' | 'graphite';
export type SeedKey = 'accent' | 'bg' | 'fg' | 'userBubble';

export type SeedColors = Record<SeedKey, string>;

export interface VisualPreset {
  id: VisualPresetId;
  label: string;
  description: string;
  seeds: Record<VisualAppearance, SeedColors>;
}

export const SEED_KEYS: readonly SeedKey[] = ['accent', 'bg', 'fg', 'userBubble'];

export const SEED_LABELS: Record<SeedKey, string> = {
  accent: '强调色',
  bg: '背景',
  fg: '文字',
  userBubble: '用户气泡',
};

/** CSS custom property each seed writes on <html>; tokens.css declares the same names. */
export const SEED_CSS_VARS: Record<SeedKey, string> = {
  accent: '--seed-accent',
  bg: '--seed-bg',
  fg: '--seed-fg',
  userBubble: '--seed-user-bubble',
};

export const VISUAL_PRESETS: Record<VisualPresetId, VisualPreset> = {
  catppuccin: {
    id: 'catppuccin',
    label: 'Catppuccin 护眼',
    description: '柔和的暖紫色调，长时间阅读更舒适',
    seeds: {
      light: { accent: '#8839EF', bg: '#F2F5EF', fg: '#4C4F69', userBubble: '#DCE0E8' },
      dark: { accent: '#CBA6F7', bg: '#1E1E2E', fg: '#CDD6F4', userBubble: '#313244' },
    },
  },
  orca: {
    id: 'orca',
    label: 'Orca 中性灰',
    description: '中性灰阶配蓝色强调，接近 Orca 的默认外观',
    seeds: {
      light: { accent: '#2563EB', bg: '#FAFAFA', fg: '#18181B', userBubble: '#E4E4E7' },
      dark: { accent: '#60A5FA', bg: '#111113', fg: '#F4F4F5', userBubble: '#27272A' },
    },
  },
  graphite: {
    id: 'graphite',
    label: '石墨灰',
    description: '中性石墨灰配低饱和紫，界面安静、信息更密',
    seeds: {
      light: { accent: '#6D5BD0', bg: '#F7F7F7', fg: '#1E1E1E', userBubble: '#EBEBEB' },
      dark: { accent: '#A799E6', bg: '#1F1F1F', fg: '#CCCCCC', userBubble: '#2A2A2A' },
    },
  },
};

export const DEFAULT_PRESET_ID: VisualPresetId = 'catppuccin';
export const VISUAL_STYLE_STORAGE_KEY = 'aha.visualStyle';

export interface VisualStyleState {
  preset: VisualPresetId;
  overrides: Record<VisualAppearance, Partial<SeedColors>>;
}

export const DEFAULT_VISUAL_STYLE: VisualStyleState = {
  preset: DEFAULT_PRESET_ID,
  overrides: { light: {}, dark: {} },
};

const HEX_SHORT = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX_LONG = /^#?([0-9a-f]{6})$/i;

/** `#abc`, `abc`, `#AABBCC` or `aabbcc` → `#AABBCC`; anything else → null. */
export function normalizeHexColor(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  const short = HEX_SHORT.exec(value);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase();
  const long = HEX_LONG.exec(value);
  return long ? `#${long[1]}`.toUpperCase() : null;
}

/** A complete six-digit color, with or without `#`; used to preview while typing without expanding `#RGB`. */
export function isFullHexColor(input: string): boolean {
  return HEX_LONG.test(input.trim());
}

export function isPresetId(value: unknown): value is VisualPresetId {
  return value === 'catppuccin' || value === 'orca' || value === 'graphite';
}

function parseOverrides(raw: unknown): Partial<SeedColors> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Partial<SeedColors> = {};
  for (const key of SEED_KEYS) {
    const hex = normalizeHexColor((raw as Record<string, unknown>)[key]);
    if (hex) out[key] = hex;
  }
  return out;
}

/** Tolerant parse of the persisted JSON: unknown presets and invalid colors fall back to defaults. */
export function parseVisualStyle(raw: string | null | undefined): VisualStyleState {
  if (!raw) return DEFAULT_VISUAL_STYLE;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return DEFAULT_VISUAL_STYLE;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_VISUAL_STYLE;
  const record = value as Record<string, unknown>;
  const overrides = (typeof record.overrides === 'object' && record.overrides !== null ? record.overrides : {}) as Record<string, unknown>;
  return {
    preset: isPresetId(record.preset) ? record.preset : DEFAULT_PRESET_ID,
    overrides: { light: parseOverrides(overrides.light), dark: parseOverrides(overrides.dark) },
  };
}

export function serializeVisualStyle(state: VisualStyleState): string {
  return JSON.stringify(state);
}

export function resolveSeeds(state: VisualStyleState, appearance: VisualAppearance): SeedColors {
  return { ...VISUAL_PRESETS[state.preset].seeds[appearance], ...state.overrides[appearance] };
}

export function hasOverrides(state: VisualStyleState): boolean {
  return Object.keys(state.overrides.light).length > 0 || Object.keys(state.overrides.dark).length > 0;
}

export type SeedUpdate = { ok: true; state: VisualStyleState } | { ok: false; error: string };

/** Sets one seed for one appearance; a value equal to the preset's drops the override. */
export function withSeed(state: VisualStyleState, appearance: VisualAppearance, key: SeedKey, input: string): SeedUpdate {
  const hex = normalizeHexColor(input);
  if (!hex) return { ok: false, error: '请输入 #RRGGBB 或 #RGB 格式的颜色' };
  const current = { ...state.overrides[appearance] };
  if (VISUAL_PRESETS[state.preset].seeds[appearance][key] === hex) delete current[key];
  else current[key] = hex;
  return { ok: true, state: { ...state, overrides: { ...state.overrides, [appearance]: current } } };
}

/** Switching preset starts from that preset's own colors. */
export function withPreset(_state: VisualStyleState, preset: VisualPresetId): VisualStyleState {
  return { preset, overrides: { light: {}, dark: {} } };
}

export function withPresetDefaults(state: VisualStyleState): VisualStyleState {
  return { preset: state.preset, overrides: { light: {}, dark: {} } };
}

/** Canvas colors for the native window background (both appearances, so a theme flip never flashes). */
export function canvasColors(state: VisualStyleState): { light: string; dark: string } {
  return { light: resolveSeeds(state, 'light').bg, dark: resolveSeeds(state, 'dark').bg };
}

export function applySeedsToDocument(seeds: SeedColors, root: HTMLElement): void {
  for (const key of SEED_KEYS) root.style.setProperty(SEED_CSS_VARS[key], seeds[key]);
}

// ---- Store (localStorage-backed, shared by the main and settings windows via `storage`) ----

function readStorage(): VisualStyleState {
  try {
    return typeof localStorage === 'undefined'
      ? DEFAULT_VISUAL_STYLE
      : parseVisualStyle(localStorage.getItem(VISUAL_STYLE_STORAGE_KEY));
  } catch {
    return DEFAULT_VISUAL_STYLE;
  }
}

let state: VisualStyleState = readStorage();
const listeners = new Set<() => void>();

function commit(next: VisualStyleState) {
  state = next;
  try {
    localStorage.setItem(VISUAL_STYLE_STORAGE_KEY, serializeVisualStyle(next));
  } catch {
    /* storage unavailable: the change still applies for this session */
  }
  for (const listener of listeners) listener();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key !== VISUAL_STYLE_STORAGE_KEY) return;
    state = readStorage();
    for (const listener of listeners) listener();
  });
}

export const visualStyleStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getState: () => state,
  setPreset(preset: VisualPresetId) {
    if (preset !== state.preset || hasOverrides(state)) commit(withPreset(state, preset));
  },
  setSeed(appearance: VisualAppearance, key: SeedKey, input: string): string | null {
    const result = withSeed(state, appearance, key, input);
    if (!result.ok) return result.error;
    commit(result.state);
    return null;
  },
  resetToPresetDefaults() {
    commit(withPresetDefaults(state));
  },
};

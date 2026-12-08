import type { ITheme } from '@xterm/xterm';

export type TerminalAppearance = 'light' | 'dark';
export type TerminalAppearancePreference = 'system' | TerminalAppearance;
export const TERMINAL_APPEARANCE_STORAGE_KEY = 'aha.terminal.appearance';

// Light backgrounds use 4.5 to rescue white-on-white ANSI text; dark uses 3 to keep near-background glyphs legible without washing saturated colors.
export const TERMINAL_MIN_CONTRAST_RATIO: Record<TerminalAppearance, number> = {
  light: 4.5,
  dark: 3,
};

function prefersSystemDark(): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export function resolveInitialAppearancePreference(): TerminalAppearancePreference {
  try {
    const saved =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(TERMINAL_APPEARANCE_STORAGE_KEY)
        : null;
    if (saved === 'dark' || saved === 'light' || saved === 'system') return saved;
  } catch {
    /* ignore storage errors */
  }
  return 'system';
}

export function resolveTerminalAppearance(
  preference: TerminalAppearancePreference,
  systemDark = prefersSystemDark(),
): TerminalAppearance {
  if (preference === 'dark' || preference === 'light') return preference;
  return systemDark ? 'dark' : 'light';
}

export function resolveInitialTerminalAppearance(): TerminalAppearance {
  return resolveTerminalAppearance(resolveInitialAppearancePreference());
}

// Matches --font-mono in src/styles/tokens.css (xterm cannot read CSS variables).
export const TERMINAL_FONT_FAMILY =
  '"Cascadia Mono", "SF Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, "Sarasa Mono SC", "Noto Sans Mono CJK SC", "Microsoft YaHei UI", monospace';

/** The base palette with the visual-style seeds as canvas and text, so terminals match the UI. */
export function terminalThemeWithSeeds(
  appearance: TerminalAppearance,
  seeds: { bg: string; fg: string } | null,
): ITheme {
  const base = TERMINAL_THEMES[appearance];
  if (!seeds) return base;
  return { ...base, background: seeds.bg, foreground: seeds.fg, cursorAccent: seeds.bg };
}

// Catppuccin Latte / Mocha ANSI palettes (MIT, catppuccin/catppuccin). The light
// background is the workbench canvas #F2F5EF instead of Latte's base so the
// terminal blends into the surrounding UI.
export const TERMINAL_THEMES: Record<TerminalAppearance, ITheme> = {
  light: {
    background: '#F2F5EF',
    foreground: '#4C4F69',
    cursor: '#DC8A78',
    cursorAccent: '#F2F5EF',
    selectionBackground: '#D4D3EA',
    selectionInactiveBackground: '#DDE0E4',
    selectionForeground: '#36384E',
    scrollbarSliderBackground: 'rgba(108, 111, 133, 0.28)',
    scrollbarSliderHoverBackground: 'rgba(108, 111, 133, 0.48)',
    scrollbarSliderActiveBackground: 'rgba(76, 79, 105, 0.6)',
    overviewRulerBorder: 'transparent',
    black: '#5C5F77',
    red: '#D20F39',
    green: '#40A02B',
    yellow: '#DF8E1D',
    blue: '#1E66F5',
    magenta: '#EA76CB',
    cyan: '#179299',
    white: '#ACB0BE',
    brightBlack: '#6C6F85',
    brightRed: '#D20F39',
    brightGreen: '#40A02B',
    brightYellow: '#DF8E1D',
    brightBlue: '#1E66F5',
    brightMagenta: '#EA76CB',
    brightCyan: '#179299',
    brightWhite: '#BCC0CC',
  },
  dark: {
    background: '#1E1E2E',
    foreground: '#CDD6F4',
    cursor: '#F5E0DC',
    cursorAccent: '#1E1E2E',
    selectionBackground: '#45475A',
    selectionInactiveBackground: '#313244',
    selectionForeground: '#CDD6F4',
    scrollbarSliderBackground: 'rgba(166, 173, 200, 0.28)',
    scrollbarSliderHoverBackground: 'rgba(166, 173, 200, 0.48)',
    scrollbarSliderActiveBackground: 'rgba(205, 214, 244, 0.6)',
    overviewRulerBorder: 'transparent',
    black: '#45475A',
    red: '#F38BA8',
    green: '#A6E3A1',
    yellow: '#F9E2AF',
    blue: '#89B4FA',
    magenta: '#F5C2E7',
    cyan: '#94E2D5',
    white: '#BAC2DE',
    brightBlack: '#585B70',
    brightRed: '#F38BA8',
    brightGreen: '#A6E3A1',
    brightYellow: '#F9E2AF',
    brightBlue: '#89B4FA',
    brightMagenta: '#F5C2E7',
    brightCyan: '#94E2D5',
    brightWhite: '#A6ADC8',
  },
};

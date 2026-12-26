import { TerminalSession, INITIAL_TERMINAL_STATE, type PtyTerminalHandle, type TerminalSessionState } from './terminal-session';
import {
  resolveInitialAppearancePreference,
  resolveTerminalAppearance,
  TERMINAL_APPEARANCE_STORAGE_KEY,
  TERMINAL_MIN_CONTRAST_RATIO,
  terminalThemeWithSeeds,
  type TerminalAppearance,
  type TerminalAppearancePreference,
} from './terminal-appearance';
import { resolveSeeds, visualStyleStore } from './visual-style';
import type { ITheme } from '@xterm/xterm';

type Listener = () => void;

interface OverviewFields {
  phase: TerminalSessionState['phase'];
  error: TerminalSessionState['error'];
  exitCode: TerminalSessionState['exitCode'];
  cwd: TerminalSessionState['cwd'];
}

const sessions = new Map<string, TerminalSession>();
const lastOverview = new Map<string, OverviewFields>();
const listeners = new Set<Listener>();
const appearanceListeners = new Set<Listener>();
const overviewListeners = new Set<Listener>();
const byTerminal = new Map<string, Set<Listener>>();
let revision = 0;
let overviewRevision = 0;
const savedFont = Number(localStorage.getItem('aha.terminal.fontSize'));
let fontSize = savedFont >= 10 && savedFont <= 24 ? savedFont : 14;
let appearancePreference: TerminalAppearancePreference = resolveInitialAppearancePreference();
let appearance: TerminalAppearance = resolveTerminalAppearance(appearancePreference);

function emit(set: Iterable<Listener> | undefined) {
  if (!set) return;
  for (const listener of [...set]) listener();
}

function notifyAppearance() {
  revision++;
  emit(appearanceListeners);
  emit(listeners);
}

function overviewChanged(id: string, next: TerminalSessionState): boolean {
  const prev = lastOverview.get(id);
  if (
    prev &&
    prev.phase === next.phase &&
    prev.error === next.error &&
    prev.exitCode === next.exitCode &&
    prev.cwd === next.cwd
  ) {
    return false;
  }
  lastOverview.set(id, { phase: next.phase, error: next.error, exitCode: next.exitCode, cwd: next.cwd });
  return true;
}

function notifyTerminal(id: string, forceOverview = false) {
  revision++;
  const session = sessions.get(id);
  const metaChanged = forceOverview || (session ? overviewChanged(id, session.getSnapshot()) : lastOverview.delete(id));
  emit(byTerminal.get(id));
  if (metaChanged) {
    overviewRevision++;
    emit(overviewListeners);
  }
  emit(listeners);
}

let themeCache: { appearance: TerminalAppearance; style: unknown; theme: ITheme } | null = null;

/** Stable object per (appearance, visual style) so consumers can compare by identity. */
function currentTerminalTheme(): ITheme {
  const style = visualStyleStore.getState();
  if (themeCache && themeCache.appearance === appearance && themeCache.style === style) return themeCache.theme;
  const theme = terminalThemeWithSeeds(appearance, resolveSeeds(style, appearance));
  themeCache = { appearance, style, theme };
  return theme;
}

function syncSessionsTheme() {
  const theme = currentTerminalTheme();
  const minContrast = TERMINAL_MIN_CONTRAST_RATIO[appearance];
  for (const session of sessions.values()) session.setTheme(theme, minContrast);
}

function applyResolvedAppearance(next: TerminalAppearance) {
  if (next === appearance) return;
  appearance = next;
  syncSessionsTheme();
  notifyAppearance();
}

function syncElectronThemeSource(pref: TerminalAppearancePreference) {
  if (typeof window === 'undefined') return;
  const setThemeSource = (
    window as {
      vibeMeet?: {
        setThemeSource?: (
          source: TerminalAppearancePreference,
        ) => Promise<{ shouldUseDarkColors: boolean }>;
      };
    }
  ).vibeMeet?.setThemeSource;
  if (!setThemeSource) return;
  void setThemeSource(pref)
    .then((res) => {
      if (appearancePreference === 'system' && res && typeof res.shouldUseDarkColors === 'boolean') {
        applyResolvedAppearance(res.shouldUseDarkColors ? 'dark' : 'light');
      }
    })
    .catch(() => {
      /* ignore IPC unavailable in browser-only mode */
    });
}

const colorSchemeMedia =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
colorSchemeMedia?.addEventListener?.('change', (event) => {
  if (appearancePreference !== 'system') return;
  applyResolvedAppearance(event.matches ? 'dark' : 'light');
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key !== TERMINAL_APPEARANCE_STORAGE_KEY) return;
    const nextPref = resolveInitialAppearancePreference();
    const nextAppearance = resolveTerminalAppearance(nextPref);
    if (nextPref === appearancePreference && nextAppearance === appearance) return;
    appearancePreference = nextPref;
    if (nextAppearance !== appearance) {
      appearance = nextAppearance;
      syncSessionsTheme();
    }
    notifyAppearance();
  });
}

syncElectronThemeSource(appearancePreference);

visualStyleStore.subscribe(() => {
  syncSessionsTheme();
  notifyAppearance();
});

function subscribeTerminal(id: string, listener: Listener): () => void {
  let set = byTerminal.get(id);
  if (!set) byTerminal.set(id, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) byTerminal.delete(id);
  };
}

export const terminalSessionStore = {
  /** Subscribes to every terminal and appearance change (legacy catch-all). */
  subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  /** Fires only when appearance, visual style, or terminal font size changes (never on PTY OSC traffic). */
  subscribeAppearance(listener: Listener) {
    appearanceListeners.add(listener);
    return () => { appearanceListeners.delete(listener); };
  },
  /** Fires only when a terminal's phase, error, exitCode, or cwd changes (ignores title/commandRunning ticks). */
  subscribeOverview(listener: Listener) {
    overviewListeners.add(listener);
    return () => { overviewListeners.delete(listener); };
  },
  /** Fires only when this single terminal's state changes or closes. */
  subscribeTerminal,
  /** Fires only when any terminal in `ids` changes state or closes. */
  subscribeTerminals(ids: readonly (string | null | undefined)[], listener: Listener): () => void {
    const unique = new Set<string>();
    for (const id of ids) if (id) unique.add(id);
    if (!unique.size) return () => {};
    const offs = [...unique].map((id) => subscribeTerminal(id, listener));
    return () => { for (const off of offs) off(); };
  },
  getSnapshot: () => revision,
  getOverviewSnapshot: () => overviewRevision,
  getState: (id: string) => sessions.get(id)?.getSnapshot() ?? INITIAL_TERMINAL_STATE,
  getFontSize: () => fontSize,
  getAppearance: () => appearance,
  getAppearancePreference: () => appearancePreference,
  getTerminalTheme: currentTerminalTheme,
  setAppearance(value: TerminalAppearancePreference) {
    appearancePreference = value;
    try {
      localStorage.setItem(TERMINAL_APPEARANCE_STORAGE_KEY, value);
    } catch {
      /* ignore storage errors */
    }
    const next = resolveTerminalAppearance(value);
    if (next !== appearance) {
      appearance = next;
      syncSessionsTheme();
    }
    notifyAppearance();
    syncElectronThemeSource(value);
  },
  acquire(id: string, transport: PtyTerminalHandle) {
    let session = sessions.get(id);
    if (!session) {
      session = new TerminalSession(
        transport,
        fontSize,
        () => notifyTerminal(id),
        currentTerminalTheme(),
        TERMINAL_MIN_CONTRAST_RATIO[appearance],
      );
      sessions.set(id, session);
      overviewChanged(id, session.getSnapshot());
    }
    return session;
  },
  async close(id: string) {
    const session = sessions.get(id);
    if (session) {
      await session.close();
      sessions.delete(id);
      lastOverview.delete(id);
      notifyTerminal(id, true);
    }
  },
  setFontSize(value: number) {
    fontSize = Math.max(10, Math.min(24, value));
    localStorage.setItem('aha.terminal.fontSize', String(fontSize));
    for (const session of sessions.values()) session.setFontSize(fontSize);
    notifyAppearance();
  },
};

// Main-window chrome policy: frameless/integrated titlebar options per platform and the persisted
// canvas colors that keep the cold-start frame equal to the renderer's --bg-canvas.
// Platform split follows Orca src/renderer/src/app-shell/chrome/desktop-window-chrome.ts
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { themeBackgroundColor } from './renderer-security.js';

/** Height of the integrated renderer titlebar (src/styles/tokens.css --titlebar-height). */
export const TITLEBAR_HEIGHT = 36;

export interface MainWindowChromeOptions {
  frame?: boolean;
  titleBarStyle?: 'hidden';
  trafficLightPosition?: { x: number; y: number };
}

/**
 * macOS keeps native traffic lights centred on the 36px bar; Windows and Linux drop the native
 * frame and the renderer draws its own minimize / maximize / close buttons.
 */
export function mainWindowChromeOptions(platform: NodeJS.Platform): MainWindowChromeOptions {
  if (platform === 'darwin') {
    // The traffic-light buttons are ~14px tall; y centres them on the titlebar.
    return { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: Math.round((TITLEBAR_HEIGHT - 14) / 2) } };
  }
  return { frame: false };
}

/** Whether the platform needs renderer-drawn window controls. */
export function usesCustomWindowControls(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin';
}

export interface CanvasColors {
  light: string;
  dark: string;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Accepts only `{ light: '#RRGGBB', dark: '#RRGGBB' }`; anything else is rejected whole. */
export function normalizeCanvasColors(value: unknown): CanvasColors | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { light, dark } = value as Record<string, unknown>;
  if (typeof light !== 'string' || typeof dark !== 'string') return null;
  if (!HEX_COLOR.test(light) || !HEX_COLOR.test(dark)) return null;
  return { light: light.toUpperCase(), dark: dark.toUpperCase() };
}

/** The saved canvas for the current theme, or the built-in palette when none is saved. */
export function resolveCanvasBackground(dark: boolean, saved: CanvasColors | null): string {
  if (saved) return dark ? saved.dark : saved.light;
  return themeBackgroundColor(dark);
}

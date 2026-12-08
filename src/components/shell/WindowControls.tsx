// Renderer-drawn minimize / maximize / close buttons for the frameless Windows and Linux window,
// plus the platform probe the titlebar uses for its macOS traffic-light inset.
// Adapted from Orca src/renderer/src/app-shell/chrome/WindowControls.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { useEffect, useState, type ReactNode } from 'react';
import type { WindowControlsApi } from '../../types';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui';
import './window-controls.css';

export type WindowChromeKind = 'mac' | 'custom' | 'none';

function windowControlsApi(): WindowControlsApi | undefined {
  return typeof window === 'undefined' ? undefined : window.vibeMeet?.windowControls;
}

/** `mac`: native traffic lights; `custom`: renderer buttons; `none`: no Electron bridge (browser preview). */
export function windowChromeKind(): WindowChromeKind {
  const api = windowControlsApi();
  if (!api) return 'none';
  return api.platform === 'darwin' ? 'mac' : 'custom';
}

export function toggleWindowMaximize(): void {
  void windowControlsApi()?.toggleMaximize();
}

function useMaximized(api: WindowControlsApi): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    // Seed from main; change events alone miss a window that started maximized.
    let cancelled = false;
    void api.isMaximized().then((value) => {
      if (!cancelled) setMaximized(value);
    }).catch(() => {});
    const off = api.onMaximizedChange(setMaximized);
    return () => {
      cancelled = true;
      off();
    };
  }, [api]);
  return maximized;
}

function ControlButton({ label, className, onClick, children }: { label: string; className?: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className={`window-controls-btn${className ? ` ${className}` : ''}`} aria-label={label} onClick={onClick}>
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export function WindowControls() {
  const api = windowControlsApi();
  if (!api || api.platform === 'darwin') return null;
  return <CustomWindowControls api={api} />;
}

function CustomWindowControls({ api }: { api: WindowControlsApi }) {
  const maximized = useMaximized(api);
  return (
    <div className="window-controls" onDoubleClick={(event) => event.stopPropagation()}>
      <ControlButton label="最小化" onClick={() => void api.minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 5h10v1H0z" fill="currentColor" />
        </svg>
      </ControlButton>
      <ControlButton label={maximized ? '还原' : '最大化'} onClick={() => void api.toggleMaximize()}>
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M2 0v2H0v8h8V8h2V0H2zm6 9H1V3h7v6zM9 7H8V2H3V1h6v6z" fill="currentColor" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M0 0v10h10V0H0zm9 9H1V1h8v8z" fill="currentColor" />
          </svg>
        )}
      </ControlButton>
      {/* Main's close() runs the normal close handlers (terminal confirmation, state flush). */}
      <ControlButton label="关闭" className="is-close" onClick={() => void api.close()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1 0L0 1l4 4-4 4 1 1 4-4 4 4 1-1-4-4 4-4-1-1-4 4-4-4z" fill="currentColor" />
        </svg>
      </ControlButton>
    </div>
  );
}

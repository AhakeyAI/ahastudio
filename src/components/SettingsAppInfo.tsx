import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AppInfo } from '../types';

/** The text copied for bug reports: product, version, runtime and OS, one per line. */
export function formatAppInfo(info: AppInfo): string {
  return [
    `${info.name} ${info.version}`,
    `Electron ${info.electron} (Chromium ${info.chrome}, Node ${info.node})`,
    info.os,
  ].join('\n');
}

/** App name and version at the bottom of the settings nav, with a copy button for the full details. */
export function SettingsAppInfo() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    void window.vibeMeet.appInfo?.().then((next) => { if (live) setInfo(next); }, () => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!info) return null;
  const copy = async () => {
    const text = formatAppInfo(info);
    try {
      if (window.vibeMeet.writeClipboardText) await window.vibeMeet.writeClipboardText(text);
      else await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard unavailable: the version stays visible on screen.
    }
  };
  const label = copied ? '已复制版本信息' : '复制版本信息';
  return (
    <div className="settings-app-info">
      <span className="settings-app-info-name">{info.name}</span>
      <span className="settings-app-info-version" title={formatAppInfo(info)}>{info.version}</span>
      <button type="button" className="settings-app-info-copy" onClick={() => void copy()} aria-label={label} title={label}>
        {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
    </div>
  );
}

import { Check, Copy, FileArchive, FolderOpen } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { appUpdateClient, updateBadgeLabel } from '../lib/app-update-client';
import { exportDiagnosticsBundle, openLogsDirectory } from '../lib/renderer-diagnostics';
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
export function SettingsAppInfo({ onOpenUpdates }: { onOpenUpdates?: () => void } = {}) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const { snapshot: updateSnapshot } = useSyncExternalStore(
    appUpdateClient.subscribe,
    appUpdateClient.getSnapshot,
  );
  const badge = updateBadgeLabel(updateSnapshot);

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
  const exportBundle = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await exportDiagnosticsBundle();
    } finally {
      setExporting(false);
    }
  };
  const hasDiagnostics = Boolean(window.vibeMeet?.diagnostics);
  return (
    <div className="settings-app-info-block">
      {hasDiagnostics && (
        <div className="settings-app-info-actions">
          <button
            type="button"
            className="settings-app-info-action"
            onClick={() => void exportBundle()}
            disabled={exporting}
            title="导出运行日志与环境信息（已自动脱敏，不含 API Key 与数据库内容）"
          >
            <FileArchive size={13} aria-hidden="true" />
            <span>{exporting ? '正在导出…' : '导出诊断包'}</span>
          </button>
          <button
            type="button"
            className="settings-app-info-action"
            onClick={() => void openLogsDirectory()}
            title="在文件管理器中打开运行日志目录"
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span>打开日志目录</span>
          </button>
        </div>
      )}
      <div className="settings-app-info">
        <span className="settings-app-info-name">{info.name}</span>
        <span className="settings-app-info-version" title={formatAppInfo(info)}>{info.version}</span>
        {badge && onOpenUpdates && (
          <button
            type="button"
            className="settings-app-info-update-badge"
            onClick={onOpenUpdates}
            title="打开应用更新"
          >
            {badge}
          </button>
        )}
        <button type="button" className="settings-app-info-copy" onClick={() => void copy()} aria-label={label} title={label}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

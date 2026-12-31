import { Check, Copy, FileArchive, FolderOpen } from 'lucide-react';
import { useEffect, useState } from 'react';
import { exportDiagnosticsBundle, openLogsDirectory } from '../lib/renderer-diagnostics';
import type { AppInfo } from '../types';
import { SettingsGroup, SettingsPage, SettingsRow } from './settings/SettingsLayout';
import { Button } from './ui';

/** The text copied for bug reports: product, version, runtime and OS, one per line. */
export function formatAppInfo(info: AppInfo): string {
  return [
    `${info.name} ${info.version}`,
    `Electron ${info.electron} (Chromium ${info.chrome}, Node ${info.node})`,
    info.os,
  ].join('\n');
}

export function AboutSettingsPanel() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);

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

  const copy = async (text: string) => {
    try {
      if (window.vibeMeet.writeClipboardText) await window.vibeMeet.writeClipboardText(text);
      else await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard unavailable: the version stays visible on screen.
    }
  };
  const exportBundle = async () => {
    setExporting(true);
    try {
      await exportDiagnosticsBundle();
    } finally {
      setExporting(false);
    }
  };

  return (
    <SettingsPage title="关于与诊断" description="反馈问题时，附上版本信息和诊断包能更快定位。">
      {info && (
        <SettingsGroup settingId="app-version">
          <div className="settings-about">
            <img src="./icon-96.png" width={48} height={48} alt="" />
            <div>
              <strong>{info.name}</strong>
              <span>版本 {info.version}</span>
            </div>
            <Button variant="outline" size="sm" onClick={() => void copy(formatAppInfo(info))}>
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copied ? '已复制' : '复制版本信息'}
            </Button>
          </div>
          <dl className="settings-facts">
            <dt>Electron</dt><dd>{info.electron}</dd>
            <dt>Chromium</dt><dd>{info.chrome}</dd>
            <dt>Node.js</dt><dd>{info.node}</dd>
            <dt>系统</dt><dd>{info.os}</dd>
          </dl>
        </SettingsGroup>
      )}
      {window.vibeMeet?.diagnostics && (
        <SettingsGroup title="诊断">
          <SettingsRow
            settingId="diagnostics-bundle"
            title="诊断包"
            description="运行日志与环境信息，已自动脱敏，不含 API Key 和数据库内容。"
          >
            <Button variant="outline" size="sm" disabled={exporting} onClick={() => void exportBundle()}>
              <FileArchive size={13} aria-hidden="true" />
              {exporting ? '正在导出…' : '导出诊断包'}
            </Button>
          </SettingsRow>
          <SettingsRow settingId="logs-dir" title="运行日志" description="在文件管理器中打开日志所在的文件夹。">
            <Button variant="outline" size="sm" onClick={() => void openLogsDirectory()}>
              <FolderOpen size={13} aria-hidden="true" />
              打开日志目录
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}

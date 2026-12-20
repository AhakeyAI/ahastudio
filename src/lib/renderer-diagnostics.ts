// Renderer side of runtime diagnostics: error reports from error boundaries and the diagnostics
// bundle export. The main process redacts and rate-limits; this side only trims to the IPC caps.

import { toast } from './toast';
import type { DiagnosticsApi, RendererErrorReport } from '../types';

/** Mirrors the main-process schema caps so a report is never refused for its size. */
export const RENDERER_REPORT_LIMITS = {
  boundaryId: 120,
  name: 200,
  message: 4_000,
  stack: 16_000,
  componentStack: 16_000,
  url: 2_048,
} as const;

export const DIAGNOSTICS_EXPORTED_MESSAGE = '诊断包已导出：已自动脱敏，不含 API Key 与数据库内容';

const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

function errorParts(error: unknown): { name?: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return { name: error.name || undefined, message: error.message || String(error), stack: error.stack || undefined };
  }
  if (typeof error === 'string') return { message: error };
  try {
    return { message: JSON.stringify(error) ?? String(error) };
  } catch {
    return { message: String(error) };
  }
}

export function buildRendererErrorReport(
  boundaryId: string,
  error: unknown,
  componentStack?: string | null,
  url?: string,
): RendererErrorReport {
  const parts = errorParts(error);
  const report: RendererErrorReport = {
    boundaryId: clip(boundaryId || 'unknown', RENDERER_REPORT_LIMITS.boundaryId),
    message: clip(parts.message || '未知错误', RENDERER_REPORT_LIMITS.message),
  };
  if (parts.name) report.name = clip(parts.name, RENDERER_REPORT_LIMITS.name);
  if (parts.stack) report.stack = clip(parts.stack, RENDERER_REPORT_LIMITS.stack);
  if (componentStack) report.componentStack = clip(componentStack, RENDERER_REPORT_LIMITS.componentStack);
  if (url) report.url = clip(url, RENDERER_REPORT_LIMITS.url);
  return report;
}

function api(): DiagnosticsApi | undefined {
  return typeof window === 'undefined' ? undefined : window.vibeMeet?.diagnostics;
}

/** Best effort: reporting must never throw from an error boundary. */
export function reportRendererError(boundaryId: string, error: unknown, componentStack?: string | null): void {
  try {
    const url = typeof window === 'undefined' ? undefined : window.location?.href;
    const report = buildRendererErrorReport(boundaryId, error, componentStack, url);
    void api()?.reportRendererError(report).catch(() => {});
  } catch {
    // The console line below is the fallback record.
  }
  console.error(`[${boundaryId}] render error:`, error, componentStack ?? '');
}

/** Exports the redacted runtime bundle (main shows the folder) and reports the outcome as a toast. */
export async function exportDiagnosticsBundle(): Promise<boolean> {
  const diagnostics = api();
  if (!diagnostics) {
    toast.error('当前环境无法导出诊断包');
    return false;
  }
  try {
    const result = await diagnostics.exportBundle();
    if (result.ok) {
      toast.success(DIAGNOSTICS_EXPORTED_MESSAGE);
      return true;
    }
    if (!result.cancelled) toast.error(`导出诊断包失败：${result.error}`);
    return false;
  } catch (error) {
    toast.error(`导出诊断包失败：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export async function openLogsDirectory(): Promise<boolean> {
  const diagnostics = api();
  if (!diagnostics) {
    toast.error('当前环境无法打开日志目录');
    return false;
  }
  try {
    const result = await diagnostics.openLogsDir();
    if (!result.ok) toast.error(`无法打开日志目录：${result.error}`);
    return result.ok;
  } catch (error) {
    toast.error(`无法打开日志目录：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

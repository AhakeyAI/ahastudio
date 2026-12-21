// AppErrorBoundary: last line of defense for the whole window. A render error that no region
// boundary caught lands here instead of a white screen; the error is reported (redacted in main)
// and the person can reload the window or export a diagnostics bundle first.

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { exportDiagnosticsBundle, reportRendererError } from '../lib/renderer-diagnostics';

interface Props { children: ReactNode }
interface State { hasError: boolean; error: Error | null; exporting: boolean }

export class AppErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, exporting: false };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { hasError: true, error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportRendererError('app-root', error, info.componentStack);
  }

  private exportBundle = async () => {
    if (this.state.exporting) return;
    this.setState({ exporting: true });
    try {
      await exportDiagnosticsBundle();
    } finally {
      this.setState({ exporting: false });
    }
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const { error, exporting } = this.state;
    return (
      <div className="app-error-screen" role="alert">
        <div className="app-error-card">
          <h1 className="app-error-title">界面出现错误</h1>
          <p className="app-error-message">{error?.message || '发生了未预期的错误。'}</p>
          <p className="app-error-hint">正在运行的 Agent 与终端不受影响。重新加载界面通常即可恢复；如果反复出现，请导出诊断包反馈问题（已自动脱敏，不含 API Key 与数据库内容）。</p>
          <div className="app-error-actions">
            <button type="button" className="recoverable-error-button is-primary" onClick={() => window.location.reload()}>
              重新加载
            </button>
            <button type="button" className="recoverable-error-button" onClick={() => void this.exportBundle()} disabled={exporting}>
              {exporting ? '正在导出…' : '导出诊断包'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

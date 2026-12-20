// RecoverableErrorBoundary: contains a render error to one region of the workspace (sidebar, main
// stage, right panel, ...) so the rest of the window keeps working. The fallback offers 重试 and
// 导出诊断包; the error is reported (redacted in main) to renderer-errors.log and the crash trail.

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { exportDiagnosticsBundle, reportRendererError } from '../lib/renderer-diagnostics';

interface Props {
  /** Stable name of the region, used in logs (e.g. `workspace-main-stage`). */
  boundaryId: string;
  /** A change of this value clears a caught error, e.g. switching to another window or tab. */
  resetKey?: unknown;
  /** Fallback heading; defaults to a generic one. */
  title?: string;
  /** Extra class on the fallback, so it can fill the region it replaces. */
  className?: string;
  children?: ReactNode;
}

interface State {
  error: Error | null;
  exporting: boolean;
}

export class RecoverableErrorBoundary extends Component<Props, State> {
  state: State = { error: null, exporting: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportRendererError(this.props.boundaryId, error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.error && !Object.is(prevProps.resetKey, this.props.resetKey)) {
      this.setState({ error: null });
    }
  }

  private retry = () => {
    this.setState({ error: null });
  };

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
    const { error, exporting } = this.state;
    if (!error) return this.props.children ?? null;
    return (
      <div
        className={`recoverable-error${this.props.className ? ` ${this.props.className}` : ''}`}
        role="alert"
        data-boundary={this.props.boundaryId}
      >
        <div className="recoverable-error-title">{this.props.title ?? '这部分界面出现了问题'}</div>
        <div className="recoverable-error-message" title={error.message}>{error.message || '未知错误'}</div>
        <div className="recoverable-error-hint">其他区域和正在运行的任务不受影响。可以重试，或导出诊断包反馈问题。</div>
        <div className="recoverable-error-actions">
          <button type="button" className="recoverable-error-button is-primary" onClick={this.retry}>重试</button>
          <button type="button" className="recoverable-error-button" onClick={() => void this.exportBundle()} disabled={exporting}>
            {exporting ? '正在导出…' : '导出诊断包'}
          </button>
        </div>
      </div>
    );
  }
}

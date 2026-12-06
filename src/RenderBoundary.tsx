import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportClientError } from './clientDiagnostics';
import type { ClientErrorScope } from '../shared/clientDiagnostics';
import { usePopoverEscape } from './usePopoverEscape';
import './renderBoundary.css';

interface Props {
  children: ReactNode; scope: ClientErrorScope; resetKey?: string; rawText?: string;
  /** Panel scope: what the panel is called, a close action, and whether it replaces a modal dialog. */
  label?: string; onClose?: () => void; variant?: 'inline' | 'dialog';
}

/** "此面板出错 [重试] [关闭]": a broken panel or dialog never takes the rest of the page down. */
function PanelFallback({ label, dialog, errorId, onRetry, onClose }: { label?: string; dialog: boolean; errorId: string | null; onRetry: () => void; onClose?: () => void }) {
  usePopoverEscape(dialog && Boolean(onClose), () => onClose?.());
  const body = <div className="panelRenderFallback" role="alert">
    <p>{label ? `${label}出错，暂时无法显示。` : '此面板出错，暂时无法显示。'}</p>
    <div className="panelRenderFallbackActions">
      <button type="button" onClick={onRetry}>重试</button>
      {onClose ? <button type="button" onClick={onClose}>关闭</button> : null}
    </div>
    {errorId ? <small>错误编号：{errorId}</small> : null}
  </div>;
  if (!dialog) return body;
  return <div className="modalBackdrop panelRenderFallbackBackdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose?.(); }}>
    <section className="settingsDialog panelRenderFallbackDialog" role="dialog" aria-modal="true" aria-label={label ?? '面板出错'}>{body}</section>
  </div>;
}

/** Keep a bad message/turn/panel out of the application-level error boundary. */
export class RenderBoundary extends Component<Props, { failed: boolean; errorId: string | null }> {
  state = { failed: false, errorId: null as string | null };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    const errorId = reportClientError(error, this.props.scope, info.componentStack ?? '');
    if (errorId) this.setState({ errorId });
  }
  componentDidUpdate(previous: Props) {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false, errorId: null });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.scope === 'panel') {
      return <PanelFallback label={this.props.label} dialog={this.props.variant === 'dialog'} errorId={this.state.errorId}
        onRetry={() => this.setState({ failed: false, errorId: null })} onClose={this.props.onClose} />;
    }
    const application = this.props.scope === 'application';
    return <div className={application ? 'appRenderFallback' : 'messageRenderFallback'} role="alert">
      {application ? <h1>界面暂时无法显示</h1> : <p>这部分内容暂时无法显示，其他消息仍可使用。</p>}
      {application ? <p>对话记录未被删除。请重新加载页面；错误诊断会尽可能保存在本机并上传。</p> : null}
      {this.props.rawText ? <pre>{this.props.rawText.slice(0, 48000)}</pre> : null}
      {this.props.rawText && this.props.rawText.length > 48000 ? <p>仅预览前 48,000 字符，原始记录仍然保留。</p> : null}
      <button type="button" onClick={() => application ? window.location.reload() : this.setState({ failed: false, errorId: null })}>
        {application ? '重新加载' : '重试显示'}
      </button>
      {this.state.errorId ? <small>错误编号：{this.state.errorId}</small> : null}
    </div>;
  }
}

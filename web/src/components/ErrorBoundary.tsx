import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** Short message shown if this section crashes. */
  label?: string;
  /** When this changes (e.g. the open bot), clear a previous error. */
  resetKey?: string | number | null;
}

interface State { error: Error | null }

/**
 * Catches a render crash in a chat section so it cannot blank the whole app.
 * Retry remounts the children; switching bots (resetKey) also clears the error.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ui] ${this.props.label ?? 'A section'} failed to render`, error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="inline-error" role="alert">
        <span>{this.props.label ?? 'This section hit a problem.'}</span>
        <button type="button" className="inline-error__retry" onClick={() => this.setState({ error: null })}>Retry</button>
      </div>
    );
  }
}

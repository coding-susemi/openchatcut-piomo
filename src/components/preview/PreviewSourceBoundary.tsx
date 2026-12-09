import { Component, type ReactNode } from 'react';

// Inside Remotion's sticky Player error boundary: retry only the picture,
// without losing the transport's frame, ref, fullscreen or event listeners.
export class PreviewSourceBoundary extends Component<{ sourceKey?: string; children: ReactNode }> {
  state: { error: Error | null; sourceKey?: string } = { error: null, sourceKey: this.props.sourceKey };
  static getDerivedStateFromError(error: Error) { return { error }; }
  static getDerivedStateFromProps(props: { sourceKey?: string }, state: { sourceKey?: string }) {
    return props.sourceKey !== state.sourceKey ? { sourceKey: props.sourceKey, error: null } : null;
  }
  render() {
    return this.state.error ? <div role="alert">{this.state.error.message}</div> : this.props.children;
  }
}

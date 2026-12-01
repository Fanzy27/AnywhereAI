import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  resetKey?: string | number | null
  title: string
  body: string
  retryLabel: string
  children: ReactNode
}

interface State {
  hasError: boolean
  errorMessage: string
}

/** Scoped error boundary for conversation / workspace panes so a render failure never blanks the entire app. */
export class PaneErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, errorMessage: '' }

  static getDerivedStateFromError(error: unknown): State {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return { hasError: true, errorMessage: message }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[PaneErrorBoundary]', error, info.componentStack)
    }
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' })
    }
  }

  private retry = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children
    return (
      <section className="chat-no-selection" role="alert" data-testid="pane-error-boundary">
        <h2>{this.props.title}</h2>
        <p>{this.props.body}</p>
        {this.state.errorMessage ? <p className="muted chat-mono">{this.state.errorMessage}</p> : null}
        <div className="row gap-2" style={{ marginTop: 'var(--s2)' }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={this.retry}>
            {this.props.retryLabel}
          </button>
        </div>
      </section>
    )
  }
}

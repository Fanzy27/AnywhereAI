import { Component, type ErrorInfo, type ReactNode } from 'react'
import { copyText } from '../lib/clipboard'
import { recordRenderError } from '../lib/diagnostics'

interface Props {
  resetKey?: string | number | null
  title: string
  body: string
  retryLabel: string
  homeLabel?: string
  onGoHome?: () => void
  copyLabel?: string
  copiedLabel?: string
  children: ReactNode
}

interface State {
  hasError: boolean
  errorMessage: string
  errorStack: string
  copied: boolean
}

/** Scoped error boundary for conversation / page / root panes so a render failure never blanks the entire app. */
export class PaneErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, errorMessage: '', errorStack: '', copied: false }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    const message = error instanceof Error ? error.message : String(error ?? '')
    const stack = error instanceof Error && error.stack ? error.stack.slice(0, 600) : ''
    return { hasError: true, errorMessage: message, errorStack: stack, copied: false }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    recordRenderError(error, info.componentStack || undefined)
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[PaneErrorBoundary]', error, info.componentStack)
    }
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '', errorStack: '', copied: false })
    }
  }

  private retry = (): void => {
    this.setState({ hasError: false, errorMessage: '', errorStack: '', copied: false })
  }

  private handleCopy = (): void => {
    const hash = typeof window !== 'undefined' ? window.location.hash : ''
    const summary = [
      `Route: ${hash || '#'}`,
      `Error: ${this.state.errorMessage || 'Unknown render error'}`,
      this.state.errorStack,
    ].filter(Boolean).join('\n')
    void copyText(summary).then((ok) => {
      if (ok) this.setState({ copied: true })
    })
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children
    return (
      <section className="chat-no-selection" role="alert" data-testid="pane-error-boundary">
        <h2>{this.props.title}</h2>
        <p>{this.props.body}</p>
        {this.state.errorMessage ? <p className="muted chat-mono">{this.state.errorMessage}</p> : null}
        <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={this.retry}>
            {this.props.retryLabel}
          </button>
          {this.props.onGoHome && this.props.homeLabel ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                this.retry()
                this.props.onGoHome?.()
              }}
            >
              {this.props.homeLabel}
            </button>
          ) : null}
          {this.props.copyLabel ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={this.handleCopy}>
              {this.state.copied ? (this.props.copiedLabel ?? this.props.copyLabel) : this.props.copyLabel}
            </button>
          ) : null}
        </div>
      </section>
    )
  }
}

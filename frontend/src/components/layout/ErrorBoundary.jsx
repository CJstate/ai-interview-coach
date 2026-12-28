import { Component } from 'react'
import { AlertOctagon, RotateCcw } from 'lucide-react'

/**
 * Top-level React error boundary.
 *
 * Without one boundary anywhere in the tree, a single render-time exception unmounts the
 * whole React root and the user sees a blank page with no explanation and no way out.
 * That is exactly the failure reported on the report page, so every routed page is
 * wrapped in this.
 *
 * `resetKey` is normally the route pathname: navigating anywhere re-mounts the boundary
 * and clears the error, so the user can always escape a broken page.
 */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null, info: null }
    this.handleReset = this.handleReset.bind(this)
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidUpdate(prevProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.handleReset()
    }
  }

  componentDidCatch(error, info) {
    this.setState({ info })
    console.error('[ui] render error caught by ErrorBoundary:', error, info)
  }

  handleReset() {
    this.setState({ error: null, info: null })
  }

  render() {
    const { error, info } = this.state
    const { children, label } = this.props
    if (!error) return children

    return (
      <div className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="w-full max-w-lg rounded-sm border border-red-500/30 bg-[rgb(var(--c-bg-secondary))] p-8">
          <div className="flex items-center gap-3 mb-4">
            <div className="p-2.5 rounded-sm bg-red-500/10 text-[rgb(var(--c-danger))]">
              <AlertOctagon size={20} />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[rgb(var(--c-text-primary))] tracking-tight">
                {label || 'This view failed to render'}
              </h2>
              <p className="text-[11px] font-mono uppercase tracking-widest text-[rgb(var(--c-text-primary))]/40">
                The rest of the app is still running
              </p>
            </div>
          </div>

          <pre className="mb-5 max-h-40 overflow-auto rounded border border-[rgb(var(--c-border))]/12 bg-black/40 p-3 text-[11px] leading-relaxed text-[rgb(var(--c-danger))]/90 whitespace-pre-wrap">
            {String(error?.message || error)}
            {info?.componentStack
              ? `\n${info.componentStack.split('\n').slice(0, 6).join('\n')}`
              : ''}
          </pre>

          <div className="flex flex-wrap gap-3">
            <button
              onClick={this.handleReset}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-sm bg-[rgb(var(--c-text-primary))]/[0.06] border border-[rgb(var(--c-border))]/[0.1] text-[rgb(var(--c-text-primary))] text-[11px] font-mono uppercase tracking-widest hover:bg-[rgb(var(--c-text-primary))]/[0.1]"
            >
              <RotateCcw size={13} /> Try again
            </button>
            <a
              href="/"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-sm border border-[rgb(var(--c-border))]/[0.1] text-[rgb(var(--c-text-primary))]/70 text-[11px] font-mono uppercase tracking-widest hover:bg-[rgb(var(--c-text-primary))]/[0.06]"
            >
              Back to home
            </a>
          </div>
        </div>
      </div>
    )
  }
}
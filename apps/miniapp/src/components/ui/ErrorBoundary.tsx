import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  /** Where the boundary sits, for the console line ("app", "screen", "admin") */
  name: string
  /** Light for the admin (white UI), dark for the player app */
  tone?: 'dark' | 'light'
  /** Fill the screen (the root) or only the content area (one screen inside the shell) */
  full?: boolean
  /**
   * A crashed screen is cleared when this changes (the shell passes the path), so moving to
   * another page recovers without remounting healthy screens on every navigation
   */
  resetKey?: string
}

interface State {
  error: Error | null
}

/**
 * Without a boundary, one exception while rendering unmounts the whole app
 * and leaves a white page with no message. This catches it, says so in plain
 * words, offers a reload and logs the error with where it happened, so the
 * next person has something to go on. Used at the root and around each
 * screen in the app shell (where moving to another page clears it: resetKey).
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[${this.props.name}] a screen crashed while rendering`, error, info.componentStack)
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    const light = this.props.tone === 'light'
    return (
      <div
        role="alert"
        className={[
          'mx-auto flex max-w-[420px] flex-col items-center justify-center gap-3 px-6 text-center',
          this.props.full ? 'min-h-dvh' : 'min-h-[50dvh]',
        ].join(' ')}
      >
        <p className={light ? 'text-lg font-semibold text-neutral-900' : 'font-display text-lg font-bold text-cloud'}>Something went wrong</p>
        <p className={light ? 'text-[14px] text-neutral-600' : 'text-[14px] text-mist'}>
          This screen hit a problem and stopped. Reload the page to carry on. Nothing you saved is lost.
        </p>
        <button
          type="button"
          className={
            light
              ? 'rounded-md bg-neutral-900 px-5 py-2.5 text-[14px] font-semibold text-white'
              : 'tap rounded-field bg-brand px-5 font-display font-bold text-white'
          }
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    )
  }
}

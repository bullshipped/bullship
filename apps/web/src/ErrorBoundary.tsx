import { Component, type ReactNode } from 'react'

/**
 * Catches a render error anywhere in the app and shows it with a way back, instead of a blank
 * page. Changing the URL (another page) clears it.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error?: Error; at?: string }> {
  state: { error?: Error; at?: string } = {}

  static getDerivedStateFromError(error: Error) {
    return { error, at: location.hash }
  }

  componentDidMount() {
    window.addEventListener('hashchange', this.reset)
  }

  componentWillUnmount() {
    window.removeEventListener('hashchange', this.reset)
  }

  reset = () => {
    if (this.state.error && location.hash !== this.state.at) this.setState({ error: undefined, at: undefined })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <main className="crash" role="alert">
        <h1>Something went wrong on this page</h1>
        <p>Bullship hit an error while showing it. Other pages still work.</p>
        <pre className="mono">{error.message}</pre>
        <p>
          <button type="button" onClick={() => location.reload()}>
            Reload
          </button>{' '}
          <a href="#/">Go home</a>
        </p>
      </main>
    )
  }
}

import { Component, type ErrorInfo, type ReactNode } from 'react';
import './ErrorBoundary.css';

interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Top-level boundary that catches unexpected render/lifecycle errors and offers
 * a calm editorial recovery action without leaving a blank screen.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Photo processing stays strictly local; avoid leaking user file info.
  }

  private handleReset = () => {
    this.props.onReset?.();
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <main className="error-boundary" role="alert">
          <div className="error-boundary__card">
            <h1 className="error-boundary__title">Something went wrong</h1>
            <p className="error-boundary__body">
              The editor ran into an unexpected issue. Your photo stayed on your
              device and was never uploaded.
            </p>
            <button
              type="button"
              className="error-boundary__btn"
              onClick={this.handleReset}
            >
              Start over
            </button>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}

import { Component, type ReactNode } from 'react';

/**
 * If one card throws while drawing, only that card shows a calm message; the rest of the screen
 * (alerts above all) keeps working. It retries by itself on the next update after a few seconds.
 */
export class CardBoundary extends Component<{ name: string; children: ReactNode }, { failedAt: number | null }> {
  override state = { failedAt: null as number | null };

  static getDerivedStateFromError(): { failedAt: number } {
    return { failedAt: Date.now() };
  }

  override componentDidCatch(error: unknown): void {
    console.error(`[web] the ${this.props.name} card failed to draw`, error);
  }

  override render(): ReactNode {
    if (this.state.failedAt !== null) {
      if (Date.now() - this.state.failedAt > 5000) {
        // try again on a later render
        queueMicrotask(() => this.setState({ failedAt: null }));
      }
      return (
        <div className="card-error" role="status">
          <p className="card-error__title">{this.props.name} could not be shown</p>
          <p className="card-error__body">The rest of the screen is still live. This card will try again by itself.</p>
        </div>
      );
    }
    return this.props.children;
  }
}

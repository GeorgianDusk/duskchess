import { Component, type ReactNode } from "react";

/**
 * Keeps the header, a running transaction and the connection when one page can't be shown. The usual reason is a page
 * that was never opened before the app was updated: its file is gone from the server, and only a reload finds the new one.
 */
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError = (): { failed: boolean } => ({ failed: true });
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="narrow" role="alert">
        <h1>This page couldn’t be opened</h1>
        <p>Dusk.Chess may have been updated since you came here. Reloading gets the current version, and your games go on.</p>
        <button type="button" className="primary" onClick={() => location.reload()}>
          Reload the page
        </button>
      </section>
    );
  }
}

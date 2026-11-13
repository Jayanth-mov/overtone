/**
 * Wraps every docked panel: Suspense for the lazy chunk and an error boundary
 * so one broken panel never takes down the workspace. "Reload panel" re-imports
 * the panel's module (a failed dynamic import is otherwise cached by React.lazy).
 */
import { Component, Suspense, lazy, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import { LoaderCircle, RotateCcw, TriangleAlert } from 'lucide-react';
import { PANELS, type PanelId } from '../../panels/registry';

interface BoundaryProps {
  title: string;
  onRetry(): void;
  children: ReactNode;
}

interface BoundaryState {
  error: Error | null;
}

class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[panel ${this.props.title}] crashed`, error, info.componentStack);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="ot-panel" role="alert" data-panel-error={this.props.title}>
        <div className="ot-empty">
          <TriangleAlert size={22} strokeWidth={1.5} className="ot-error-text" aria-hidden />
          <div className="ot-empty-title">{this.props.title} stopped working</div>
          <div className="ot-panel-error-text">{error.message || error.name}</div>
          <button type="button" className="ot-btn" onClick={this.props.onRetry}>
            <RotateCcw size={13} /> Reload panel
          </button>
        </div>
      </div>
    );
  }
}

function PanelLoading() {
  // Only show a spinner when loading takes a moment, to avoid flashes.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setVisible(true), 250);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="ot-panel">
      <div className="ot-empty">{visible && <LoaderCircle size={18} className="ot-spin" aria-label="Loading panel" />}</div>
    </div>
  );
}

export function PanelFrame({ id }: { id: PanelId }) {
  const def = PANELS[id];
  const [attempt, setAttempt] = useState(0);
  const Panel = useMemo(() => (attempt === 0 ? def.component : lazy(def.load)), [attempt, def]);
  return (
    <PanelErrorBoundary key={attempt} title={def.title} onRetry={() => setAttempt((a) => a + 1)}>
      <Suspense fallback={<PanelLoading />}>
        <Panel />
      </Suspense>
    </PanelErrorBoundary>
  );
}

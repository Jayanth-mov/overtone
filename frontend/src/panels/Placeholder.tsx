import { PanelsTopLeft } from 'lucide-react';

/** Temporary body for panels that have not been built yet. */
export function Placeholder({ title, note }: { title: string; note?: string }) {
  return (
    <div className="ot-panel" data-placeholder={title}>
      <div className="ot-empty">
        <PanelsTopLeft size={22} strokeWidth={1.4} aria-hidden />
        <div className="ot-empty-title">{title}</div>
        <div className="ot-empty-text">{note ?? 'This panel is not built yet.'}</div>
      </div>
    </div>
  );
}

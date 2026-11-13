/**
 * Drop audio files anywhere in the window to import them. Only drags that
 * carry files are handled, so dockview's own tab/panel drags are unaffected.
 */
import { useEffect, useState } from 'react';
import { FileMusic } from 'lucide-react';
import { ACCEPTED_LABEL, importFiles } from './importer';

function carriesFiles(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  return !!types && Array.from(types).includes('Files');
}

export function ImportDropZone() {
  const [over, setOver] = useState(false);

  useEffect(() => {
    let depth = 0;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const hide = () => {
      depth = 0;
      setOver(false);
      if (idle) clearTimeout(idle);
      idle = null;
    };
    // dragleave is unreliable when a drag is cancelled outside the window; while
    // a drag hovers, dragover fires every ~50 ms, so silence means it ended.
    const keepAlive = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(hide, 600);
    };
    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth++;
      setOver(true);
      keepAlive();
    };
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      setOver(true);
      keepAlive();
    };
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) hide();
    };
    const onDrop = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      hide();
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) importFiles(files);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
      if (idle) clearTimeout(idle);
    };
  }, []);

  if (!over) return null;
  return (
    <div className="ot-drop-overlay" data-testid="drop-overlay" aria-hidden>
      <div className="ot-drop-box">
        <FileMusic size={38} strokeWidth={1.4} />
        <div className="ot-drop-title">Drop to import</div>
        <div className="ot-dim">{ACCEPTED_LABEL}. Analysis starts automatically.</div>
      </div>
    </div>
  );
}

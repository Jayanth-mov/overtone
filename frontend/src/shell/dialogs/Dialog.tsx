/**
 * Modal dialog chrome (title bar, body, footer) with focus handling: focus
 * moves into the dialog, Tab cycles inside it, Esc closes the topmost dialog,
 * focus returns to where it was, and global shortcuts pause while it is open.
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { suspendShortcuts } from '../commands';
import { useConfirm } from './confirm';

const stack: string[] = [];

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  title: string;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** data-testid for tests. */
  testId?: string;
}

export function Dialog({ title, onClose, children, footer, width, testId }: DialogProps) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => suspendShortcuts(), []);

  useEffect(() => {
    stack.push(id);
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const preferred = el?.querySelector<HTMLElement>('[data-autofocus]');
    const first = el?.querySelector<HTMLElement>(`.ot-dialog-body ${FOCUSABLE.split(', ').join(', .ot-dialog-body ')}`);
    (preferred ?? first ?? el)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && el) {
        const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
        if (items.length === 0) return;
        const firstItem = items[0];
        const lastItem = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === firstItem || !el.contains(document.activeElement))) {
          e.preventDefault();
          lastItem.focus();
        } else if (!e.shiftKey && (document.activeElement === lastItem || !el.contains(document.activeElement))) {
          e.preventDefault();
          firstItem.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const i = stack.lastIndexOf(id);
      if (i >= 0) stack.splice(i, 1);
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [id]);

  return createPortal(
    <div
      className="ot-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={ref}
        className="ot-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        style={width ? { width } : undefined}
        data-testid={testId}
      >
        <div className="ot-dialog-header">
          <h2 id={`${id}-title`}>{title}</h2>
          <button type="button" className="ot-icon-btn" aria-label="Close" tabIndex={-1} onClick={() => onCloseRef.current()}>
            <X size={14} />
          </button>
        </div>
        <div className="ot-dialog-body">{children}</div>
        {footer && <div className="ot-dialog-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** Renders the pending confirm() request, if any. */
export function ConfirmDialog() {
  const request = useConfirm((s) => s.request);
  if (!request) return null;
  return (
    <Dialog
      title={request.title}
      onClose={() => request.resolve(false)}
      width={420}
      testId="confirm-dialog"
      footer={
        <>
          <button type="button" className="ot-btn" onClick={() => request.resolve(false)}>
            {request.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="button"
            className={request.danger ? 'ot-btn is-danger' : 'ot-btn is-primary'}
            data-autofocus
            onClick={() => request.resolve(true)}
          >
            {request.confirmLabel ?? 'OK'}
          </button>
        </>
      }
    >
      {request.message && <p>{request.message}</p>}
    </Dialog>
  );
}

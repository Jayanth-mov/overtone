/**
 * Small UI building blocks used by the shell panels (and usable by others):
 * Select, ProgressBar, EmptyState, Section and the useNow clock hook.
 */
import { useEffect, useState, type ReactNode, type SelectHTMLAttributes } from 'react';
import clsx from 'clsx';
import { ChevronDown, ChevronRight } from 'lucide-react';

export function Select({ className, style, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={clsx('ot-select-wrap', className)} style={style}>
      <select className="ot-select" {...rest}>
        {children}
      </select>
      <ChevronDown size={12} aria-hidden />
    </span>
  );
}

export function ProgressBar({
  value,
  tone,
  indeterminate,
  className,
  label,
}: {
  value: number;
  tone?: 'ok' | 'error';
  indeterminate?: boolean;
  className?: string;
  label?: string;
}) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div
      className={clsx('ot-progress', tone && `is-${tone}`, { 'is-indeterminate': indeterminate }, className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : pct}
      aria-label={label}
    >
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="ot-empty">
      {icon}
      <div className="ot-empty-title">{title}</div>
      {children && <div className="ot-empty-text">{children}</div>}
      {action}
    </div>
  );
}

/**
 * Collapsible section with a header row, Audition-properties style. Open state
 * persists per id. Changing `openSignal` to a new non-zero value opens it (e.g.
 * to reveal a field that is about to take focus).
 */
export function Section({
  id,
  title,
  extra,
  defaultOpen = true,
  openSignal = 0,
  children,
}: {
  id: string;
  title: string;
  extra?: ReactNode;
  defaultOpen?: boolean;
  openSignal?: number;
  children: ReactNode;
}) {
  const key = `overtone.section.${id}`;
  const [open, setOpenState] = useState(() => {
    try {
      const v = localStorage.getItem(key);
      return v === null ? defaultOpen : v === '1';
    } catch {
      return defaultOpen;
    }
  });
  const setOpen = (next: boolean) => {
    setOpenState(next);
    try {
      localStorage.setItem(key, next ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  };
  const toggle = () => setOpen(!open);
  // Only a new signal opens it; the user may collapse it again afterwards.
  useEffect(() => {
    if (openSignal) setOpen(true);
  }, [openSignal]);
  return (
    <section className="ot-section" data-section={id}>
      <button type="button" className="ot-section-head" aria-expanded={open} onClick={toggle}>
        {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
        {title}
        {extra !== undefined && <span className="ot-section-extra">{extra}</span>}
      </button>
      {open && children}
    </section>
  );
}

/**
 * Scroll `container` just enough to show `el` (like scrollIntoView 'nearest'),
 * without touching any ancestor. Panels live inside dockview's overflow-hidden
 * containers, which a native scrollIntoView could otherwise shift.
 */
export function scrollIntoViewWithin(container: HTMLElement | null, el: Element | null | undefined): void {
  if (!container || !el || !(el instanceof HTMLElement)) return;
  const c = container.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  // Leave room for a sticky table header, if any.
  const header = container.querySelector('thead');
  const top = c.top + (header ? header.getBoundingClientRect().height : 0);
  if (r.top < top) container.scrollTop -= top - r.top;
  else if (r.bottom > c.bottom) container.scrollTop += r.bottom - c.bottom;
}

/** Current time (ms), re-rendering every `intervalMs` while `active`. */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || intervalMs <= 0) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, active]);
  return now;
}

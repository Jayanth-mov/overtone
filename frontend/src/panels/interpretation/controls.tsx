/**
 * Small controls shared by the Sheet, Chords & Lyrics and Interpretation
 * panels: segmented buttons, toggles and icon buttons in the flat pro-audio
 * style (2 px radius, lit when active).
 */
import clsx from 'clsx';
import type { ReactNode } from 'react';
import './controls.css';

export interface SegmentOption<T extends string | number> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  size = 'md',
  ariaLabel,
  className,
  testId,
}: {
  value: T;
  options: SegmentOption<T>[];
  onChange: (v: T) => void;
  size?: 'sm' | 'md' | 'lg';
  ariaLabel: string;
  className?: string;
  testId?: string;
}) {
  return (
    <div className={clsx('ot-seg', `ot-seg-${size}`, className)} role="radiogroup" aria-label={ariaLabel} data-testid={testId}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={clsx('ot-seg-btn', o.value === value && 'is-on')}
          title={o.title}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  title,
  disabled,
  testId,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <label className={clsx('ot-toggle', disabled && 'is-disabled')} title={title} data-testid={testId}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="ot-toggle-track" aria-hidden>
        <span className="ot-toggle-thumb" />
      </span>
      <span className="ot-toggle-label">{label}</span>
    </label>
  );
}

export function IconButton({
  onClick,
  title,
  active,
  disabled,
  children,
  testId,
  className,
}: {
  onClick: () => void;
  title: string;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={clsx('ot-ibtn', active && 'is-on', className)}
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {children}
    </button>
  );
}

/** Centered message for empty/loading/error states. */
export function PanelMessage({ icon, title, children, tone }: { icon?: ReactNode; title: string; children?: ReactNode; tone?: 'error' }) {
  return (
    <div className={clsx('ot-pmsg', tone === 'error' && 'is-error')} role={tone === 'error' ? 'alert' : undefined}>
      {icon}
      <div className="ot-pmsg-title">{title}</div>
      {children && <div className="ot-pmsg-text">{children}</div>}
    </div>
  );
}

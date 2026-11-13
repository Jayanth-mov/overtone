/** Small flat controls in the app's pro-audio style (tokens only). */
import clsx from 'clsx';
import type { ReactNode } from 'react';

export interface SegOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
}

export function Segmented<T extends string>(props: {
  value: T | null;
  options: SegOption<T>[];
  onChange: (v: T) => void;
  className?: string;
  label?: string;
}) {
  return (
    <div className={clsx('otp-seg', props.className)} role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={props.value === o.value}
          title={o.title}
          disabled={o.disabled}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Slider(props: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  /** Value restored on double-click. */
  resetTo?: number;
  title?: string;
  width?: number;
  label?: string;
  testId?: string;
}) {
  return (
    <input
      className="otp-range"
      type="range"
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      value={props.value}
      title={props.title}
      aria-label={props.label ?? props.title}
      data-testid={props.testId}
      style={props.width ? { width: props.width } : undefined}
      onChange={(e) => props.onChange(Number(e.currentTarget.value))}
      onDoubleClick={() => props.resetTo !== undefined && props.onChange(props.resetTo)}
      onKeyDown={(e) => {
        // The app's global shortcuts use the arrow keys (transport nudge);
        // a focused slider needs them for itself.
        if (SLIDER_KEYS.has(e.key)) e.stopPropagation();
      }}
    />
  );
}

const SLIDER_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export function Sep() {
  return <span className="otp-sep" aria-hidden />;
}

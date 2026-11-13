/**
 * Small flat controls in the pro-audio style, shared by the Playback and Mixer
 * panels: LED toggle, segmented switch, slider with readout, stepper.
 *
 * Buttons do not keep keyboard focus after a mouse click, so Space keeps
 * driving the transport (the usual behaviour of audio applications).
 */
import { clsx } from 'clsx';
import { useId, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react';
import styles from './controls.module.css';

/** Keep focus where it was when a control is clicked with the mouse. */
export function keepFocus(e: ReactMouseEvent) {
  e.preventDefault();
}

export function ToggleButton(props: {
  on: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
  title?: string;
  tone?: 'accent' | 'mute' | 'solo' | 'ok';
  disabled?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      className={clsx(styles.toggle, props.on && styles.on, styles[props.tone ?? 'accent'], props.className)}
      aria-pressed={props.on}
      title={props.title}
      disabled={props.disabled}
      onMouseDown={keepFocus}
      onClick={() => props.onChange(!props.on)}
      data-testid={props.testId}
    >
      <span className={styles.led} aria-hidden />
      {props.children}
    </button>
  );
}

export function Segmented<T extends string | number>(props: {
  value: T;
  options: { value: T; label: ReactNode; title?: string; disabled?: boolean }[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
  testId?: string;
}) {
  return (
    <div className={clsx(styles.segmented, props.className)} role="radiogroup" aria-label={props.label} data-testid={props.testId}>
      {props.options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          className={clsx(styles.segment, o.value === props.value && styles.segmentOn)}
          title={o.title}
          disabled={o.disabled}
          onMouseDown={keepFocus}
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
  step: number;
  onChange: (v: number) => void;
  /** Value restored on double-click. */
  resetValue?: number;
  label: string;
  readout?: ReactNode;
  disabled?: boolean;
  testId?: string;
  className?: string;
}) {
  const id = useId();
  const frac = (props.value - props.min) / (props.max - props.min);
  return (
    <div className={clsx(styles.slider, props.className)}>
      <input
        id={id}
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        disabled={props.disabled}
        aria-label={props.label}
        style={{ ['--fill' as string]: `${Math.max(0, Math.min(1, frac)) * 100}%` }}
        onChange={(e) => props.onChange(Number(e.currentTarget.value))}
        onDoubleClick={() => props.resetValue !== undefined && props.onChange(props.resetValue)}
        onKeyDown={(e) => {
          // Arrow keys belong to the slider while it has focus (not to transport nudge).
          if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown') {
            e.nativeEvent.stopImmediatePropagation();
          }
        }}
        data-testid={props.testId}
      />
      {props.readout !== undefined && (
        <output htmlFor={id} className={styles.readout}>
          {props.readout}
        </output>
      )}
    </div>
  );
}

export function Stepper(props: {
  value: ReactNode;
  onDec: () => void;
  onInc: () => void;
  decDisabled?: boolean;
  incDisabled?: boolean;
  decLabel: string;
  incLabel: string;
  testId?: string;
}) {
  return (
    <div className={styles.stepper} data-testid={props.testId}>
      <button type="button" className={styles.stepBtn} aria-label={props.decLabel} title={props.decLabel} disabled={props.decDisabled} onMouseDown={keepFocus} onClick={props.onDec}>
        −
      </button>
      <span className={styles.stepValue}>{props.value}</span>
      <button type="button" className={styles.stepBtn} aria-label={props.incLabel} title={props.incLabel} disabled={props.incDisabled} onMouseDown={keepFocus} onClick={props.onInc}>
        +
      </button>
    </div>
  );
}

export function SmallButton(props: {
  onClick: () => void;
  children: ReactNode;
  title?: string;
  disabled?: boolean;
  active?: boolean;
  testId?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={clsx(styles.small, props.active && styles.smallActive, props.className)}
      title={props.title}
      disabled={props.disabled}
      onMouseDown={keepFocus}
      onClick={props.onClick}
      data-testid={props.testId}
    >
      {props.children}
    </button>
  );
}

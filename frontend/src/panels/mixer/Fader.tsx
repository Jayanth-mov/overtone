/**
 * Vertical console fader: dB scale on the left, cap on a groove, console taper
 * (+6 dB at the top, 0 dB at 80 %, −∞ at the bottom).
 *
 * Mouse: drag the cap (Shift = fine), click the groove to jump, wheel ±0.5 dB,
 * double-click or Alt/Option-click = 0 dB. Keyboard (when focused): ↑/↓ ±0.5 dB
 * (Shift ±0.1), PageUp/PageDown ±3 dB, 0 = unity.
 */
import { clsx } from 'clsx';
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { FADER_TICKS_DB, dbToFaderPos, dbToGain, faderPosToGain, formatDb, gainToDb, gainToFaderPos } from '../../audio/mixing';
import { MAX_GAIN } from '../../audio/types';
import styles from './MixerPanel.module.css';

/** Cap height in px: the usable travel is the track height minus this (the strip meter uses the same travel). */
export const FADER_CAP_H = 14;
const CAP_H = FADER_CAP_H;

function stepDb(gain: number, deltaDb: number): number {
  const db = gainToDb(gain);
  const base = Number.isFinite(db) ? db : -72;
  return Math.min(MAX_GAIN, Math.max(0, dbToGain(Math.min(6, base + deltaDb))));
}

export function Fader(props: { gain: number; onChange: (gain: number) => void; label: string; testId?: string; disabled?: boolean }) {
  const { gain, onChange, label } = props;
  const trackRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startY: number; startPos: number; fine: boolean } | null>(null);
  const gainRef = useRef(gain);
  gainRef.current = gain;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const pos = gainToFaderPos(gain);

  // Wheel needs a non-passive listener to stop the panel from scrolling.
  useEffect(() => {
    const el = trackRef.current?.parentElement;
    if (!el || props.disabled) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      changeRef.current(stepDb(gainRef.current, dir * (e.shiftKey ? 0.1 : 0.5)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [props.disabled]);

  const posFromY = (clientY: number): number => {
    const r = trackRef.current!.getBoundingClientRect();
    const travel = Math.max(1, r.height - CAP_H);
    return Math.min(1, Math.max(0, 1 - (clientY - r.top - CAP_H / 2) / travel));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    if (e.altKey) {
      onChange(1);
      return;
    }
    const onCap = (e.target as HTMLElement).dataset.cap === '1';
    let start = pos;
    if (!onCap) {
      start = posFromY(e.clientY);
      onChange(faderPosToGain(start));
    }
    drag.current = { startY: e.clientY, startPos: start, fine: e.shiftKey };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const r = trackRef.current!.getBoundingClientRect();
    const travel = Math.max(1, r.height - CAP_H);
    const scale = e.shiftKey ? 0.2 : 1;
    const next = Math.min(1, Math.max(0, d.startPos - ((e.clientY - d.startY) / travel) * scale));
    if (e.shiftKey !== d.fine) {
      // Re-anchor when Shift changes mid-drag so the cap does not jump.
      drag.current = { startY: e.clientY, startPos: gainToFaderPos(gainRef.current), fine: e.shiftKey };
      return;
    }
    onChange(faderPosToGain(next));
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null;
    const fine = e.shiftKey ? 0.1 : 0.5;
    if (e.key === 'ArrowUp') next = stepDb(gain, fine);
    else if (e.key === 'ArrowDown') next = stepDb(gain, -fine);
    else if (e.key === 'PageUp') next = stepDb(gain, 3);
    else if (e.key === 'PageDown') next = stepDb(gain, -3);
    else if (e.key === '0') next = 1;
    if (next === null) return;
    // Keep these keys from also reaching the global shortcuts.
    e.preventDefault();
    e.nativeEvent.stopImmediatePropagation();
    onChange(next);
  };

  const db = gainToDb(gain);
  return (
    <div
      className={clsx(styles.fader, props.disabled && styles.disabled)}
      role="slider"
      tabIndex={props.disabled ? -1 : 0}
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={MAX_GAIN}
      aria-valuenow={Math.round(gain * 1000) / 1000}
      aria-valuetext={`${formatDb(db)} dB`}
      aria-disabled={props.disabled || undefined}
      title={`${label}: ${formatDb(db)} dB (double-click for 0 dB)`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => !props.disabled && onChange(1)}
      onKeyDown={onKeyDown}
      data-testid={props.testId}
    >
      <div className={styles.faderScale} aria-hidden>
        {FADER_TICKS_DB.map((t) => (
          <span key={t} className={styles.faderTick} style={{ bottom: `calc(${dbToFaderPos(t)} * (100% - ${CAP_H}px) + ${CAP_H / 2}px)` }}>
            {t > 0 ? `+${t}` : t}
          </span>
        ))}
      </div>
      <div ref={trackRef} className={styles.faderTrack}>
        <div className={styles.faderGroove} />
        <div className={styles.faderUnity} style={{ bottom: `calc(${dbToFaderPos(0)} * (100% - ${CAP_H}px) + ${CAP_H / 2}px)` }} />
        <div className={styles.faderCap} data-cap="1" style={{ bottom: `calc(${pos} * (100% - ${CAP_H}px))` }} />
      </div>
    </div>
  );
}

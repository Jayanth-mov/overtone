/** One mixer channel strip: name, M/S, fader + meter, dB readout. */
import { clsx } from 'clsx';
import { useRef, useState, type CSSProperties } from 'react';
import { dbToGain, formatDb, gainToDb, parseDb } from '../../audio/mixing';
import { MAX_GAIN, type MeterReading } from '../../audio/types';
import { keepFocus } from '../playbackFx/controls';
import { Fader } from './Fader';
import { StripMeter } from './StripMeter';
import styles from './MixerPanel.module.css';

export function stemLabel(name: string): string {
  if (name === 'mix') return 'Mix';
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const KNOWN_COLORS = new Set(['mix', 'vocals', 'drums', 'bass', 'guitar', 'piano', 'other']);

export function stemColorVar(name: string): string {
  return `var(--ot-stem-${KNOWN_COLORS.has(name) ? name : 'other'})`;
}

export interface ChannelStripProps {
  name: string;
  title: string;
  color: string;
  gain: number;
  muted?: boolean;
  soloed?: boolean;
  /** Dimmed because another strip is soloed. */
  implicitMute?: boolean;
  showMuteSolo: boolean;
  showSolo?: boolean;
  onGain: (gain: number) => void;
  onMute?: (muted: boolean) => void;
  /** `exclusive` is true for Alt/Option-click. */
  onSolo?: (solo: boolean, exclusive: boolean) => void;
  readMeter: () => MeterReading;
  master?: boolean;
  loading?: boolean;
}

/**
 * The strip's dB readout; double-click to type a value. Enter or clicking
 * elsewhere applies it (as in pro-audio editors), Escape cancels.
 */
function DbReadout(props: { gain: number; onGain: (g: number) => void; label: string; testId: string }) {
  const [editing, setEditing] = useState(false);
  // Set once the edit is applied or cancelled, so the blur that follows is ignored.
  const finished = useRef(false);
  const db = gainToDb(props.gain);
  const finish = (raw: string | null) => {
    if (finished.current) return;
    finished.current = true;
    const v = raw === null ? null : parseDb(raw);
    if (v !== null) props.onGain(Math.min(MAX_GAIN, dbToGain(Math.min(6, v))));
    setEditing(false);
  };
  if (editing) {
    return (
      <input
        className={styles.readoutInput}
        autoFocus
        defaultValue={Number.isFinite(db) ? db.toFixed(1) : '-inf'}
        aria-label={`${props.label} gain in dB`}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={(e) => finish(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') finish(null);
          else if (e.key === 'Enter') finish(e.currentTarget.value);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className={styles.readout}
      title="Double-click to type a value"
      onMouseDown={keepFocus}
      onDoubleClick={() => {
        finished.current = false;
        setEditing(true);
      }}
      data-testid={props.testId}
    >
      {formatDb(db)}
    </button>
  );
}

export function ChannelStrip(p: ChannelStripProps) {
  return (
    <div
      className={clsx(styles.strip, p.master && styles.master, p.implicitMute && styles.dimmed, p.loading && styles.loadingStrip)}
      style={{ '--strip-color': p.color } as CSSProperties}
      data-testid={`strip-${p.name}`}
      aria-label={`${p.title} channel`}
      role="group"
    >
      <div className={styles.stripHeader} title={p.title}>
        <span className={styles.stripName}>{p.title}</span>
      </div>
      <div className={styles.msRow}>
        {p.showMuteSolo ? (
          <>
            <button
              type="button"
              className={clsx(styles.msBtn, p.muted && styles.muteOn)}
              aria-pressed={!!p.muted}
              aria-label={`Mute ${p.title}`}
              title={`Mute ${p.title}`}
              disabled={p.loading}
              onMouseDown={keepFocus}
              onClick={() => p.onMute?.(!p.muted)}
              data-testid={`mute-${p.name}`}
            >
              M
            </button>
            {p.showSolo !== false && (
              <button
                type="button"
                className={clsx(styles.msBtn, p.soloed && styles.soloOn)}
                aria-pressed={!!p.soloed}
                aria-label={`Solo ${p.title}`}
                title={`Solo ${p.title} (Alt/Option-click: solo only this)`}
                disabled={p.loading}
                onMouseDown={keepFocus}
                onClick={(e) => p.onSolo?.(e.altKey ? true : !p.soloed, e.altKey)}
                data-testid={`solo-${p.name}`}
              >
                S
              </button>
            )}
          </>
        ) : (
          <span className={styles.msSpacer} />
        )}
      </div>
      <div className={styles.faderArea}>
        {p.loading ? (
          <div className={styles.loadingLabel}>Loading…</div>
        ) : (
          <>
            <Fader gain={p.gain} onChange={p.onGain} label={`${p.title} volume`} testId={`fader-${p.name}`} />
            <StripMeter read={p.readMeter} label={`${p.title} level`} testId={`meter-${p.name}`} />
          </>
        )}
      </div>
      <DbReadout gain={p.gain} onGain={p.onGain} label={p.title} testId={`readout-${p.name}`} />
    </div>
  );
}

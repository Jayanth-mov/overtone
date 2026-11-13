/**
 * Playback: how the song plays back. Source (Mix/Stems), speed 50–150 % with
 * presets (pitch preserved), transpose ±12 with the resulting key, master
 * volume, metronome (on, volume, count-in), melody guide tone, loop.
 */
import { AudioLines, Gauge, Metronome, Music, Repeat, Volume2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { engine } from '../../audio/engine';
import { shallowEqual, useEngineState } from '../../audio/hooks';
import { faderPosToGain, formatDb, gainToDb, gainToFaderPos } from '../../audio/mixing';
import { MAX_SPEED, MAX_TRANSPOSE, MIN_SPEED, MIN_TRANSPOSE, type EngineState } from '../../audio/types';
import { toggleLoop } from '../../audio/commands';
import { selectSelectedScore, useLibrary } from '../../state/library';
import { useView } from '../../state/view';
import { Segmented, Slider, SmallButton, Stepper, ToggleButton } from './controls';
import { formatTime, keyLabel, transposeKey } from './keyName';
import styles from './PlaybackFxPanel.module.css';

export const SPEED_PRESETS = [50, 60, 70, 75, 80, 90, 100, 110, 125, 150];

const pick = (s: EngineState) => ({
  loaded: s.loaded,
  source: s.source,
  hasStems: s.availableStems.length > 0 || s.pendingStems.length > 0,
  speed: s.speed,
  transpose: s.transpose,
  masterGain: s.masterGain,
  metronome: s.metronome,
  guide: s.guide,
  loop: s.loop,
  loopEnabled: s.loopEnabled,
  preparing: s.preparing,
  playing: s.playing,
  error: s.error,
});

function Section(props: { icon: ReactNode; title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className={styles.section}>
      <header className={styles.sectionHeader}>
        <span className={styles.sectionIcon} aria-hidden>
          {props.icon}
        </span>
        <h3 className={styles.sectionTitle}>{props.title}</h3>
        {props.aside && <span className={styles.sectionAside}>{props.aside}</span>}
      </header>
      <div className={styles.sectionBody}>{props.children}</div>
    </section>
  );
}

function Row(props: { label: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{props.label}</span>
      <div className={styles.rowControl}>{props.children}</div>
    </div>
  );
}

function stSigned(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
}

export default function PlaybackFxPanel() {
  const s = useEngineState(pick, shallowEqual);
  const score = useLibrary(selectSelectedScore);
  const selection = useView((v) => v.selection);
  const pct = Math.round(s.speed * 100);
  const key = score?.key;
  const shifted = key && s.transpose !== 0 ? transposeKey(key.tonic, key.mode, s.transpose) : null;
  // The metronome clicks on the score's beat grid and the guide plays its melody: until the
  // analysis has produced them (no score yet), say so instead of silently doing nothing.
  const hasBeats = (score?.bars?.length ?? 0) > 0;
  const hasMelody = (score?.melody?.length ?? 0) > 0;
  const stretchOn = s.speed !== 1 || s.transpose !== 0;

  return (
    <div className={styles.root} data-testid="playback-panel">
      <Row label="Source">
        <Segmented
          label="Playback source"
          value={s.source}
          onChange={(v) => engine.setSource(v)}
          options={[
            { value: 'mix', label: 'Mix' },
            { value: 'stems', label: 'Stems', disabled: !s.hasStems, title: s.hasStems ? undefined : 'Stems appear once separation has finished' },
          ]}
          testId="playback-source"
        />
      </Row>

      <Section
        icon={<Gauge size={13} />}
        title="Speed"
        aside={
          <span className={styles.status} data-testid="stretch-status">
            {s.preparing ? 'Preparing…' : stretchOn ? 'Time-stretch on' : 'Bypassed'}
          </span>
        }
      >
        <Slider
          label="Playback speed"
          min={MIN_SPEED * 100}
          max={MAX_SPEED * 100}
          step={1}
          value={pct}
          resetValue={100}
          onChange={(v) => engine.setSpeed(v / 100)}
          readout={`${pct} %`}
          testId="speed-slider"
        />
        <div className={styles.presets} role="group" aria-label="Speed presets">
          {SPEED_PRESETS.map((p) => (
            <SmallButton key={p} active={pct === p} onClick={() => engine.setSpeed(p / 100)} title={`${p} %`} testId={`speed-${p}`}>
              {p}
            </SmallButton>
          ))}
        </div>
      </Section>

      <Section icon={<Music size={13} />} title="Pitch">
        <Row label="Transpose">
          <Stepper
            value={`${stSigned(s.transpose)} st`}
            onDec={() => engine.setTranspose(s.transpose - 1)}
            onInc={() => engine.setTranspose(s.transpose + 1)}
            decDisabled={s.transpose <= MIN_TRANSPOSE}
            incDisabled={s.transpose >= MAX_TRANSPOSE}
            decLabel="Transpose down a semitone"
            incLabel="Transpose up a semitone"
            testId="transpose"
          />
          <SmallButton onClick={() => engine.setTranspose(0)} disabled={s.transpose === 0} title="Original key" testId="transpose-reset">
            Reset
          </SmallButton>
        </Row>
        {key && (
          <Row label="Key">
            <span className={styles.keyText} data-testid="key-readout">
              {keyLabel(key.tonic, key.mode)}
              {shifted && (
                <>
                  <span className={styles.arrow}>→</span>
                  <strong>{keyLabel(shifted.tonic, shifted.mode)}</strong>
                </>
              )}
            </span>
          </Row>
        )}
      </Section>

      <Section icon={<Volume2 size={13} />} title="Output">
        <Row label="Volume">
          <Slider
            label="Master volume"
            min={0}
            max={1}
            step={0.005}
            value={gainToFaderPos(s.masterGain)}
            resetValue={gainToFaderPos(1)}
            onChange={(v) => engine.setMasterGain(faderPosToGain(v))}
            readout={`${formatDb(gainToDb(s.masterGain))} dB`}
            testId="master-volume"
          />
        </Row>
      </Section>

      <Section icon={<Metronome size={13} />} title="Metronome">
        <Row label="Click">
          <ToggleButton on={s.metronome.enabled} onChange={(on) => engine.setMetronome({ enabled: on })} title="Metronome (K)" testId="metronome-toggle">
            On beats
          </ToggleButton>
          {s.loaded && !hasBeats && (
            <span className={styles.hint} data-testid="metronome-hint">
              No beat grid yet
            </span>
          )}
        </Row>
        <Row label="Volume">
          <Slider
            label="Metronome volume"
            min={0}
            max={1}
            step={0.01}
            value={s.metronome.volume}
            resetValue={0.6}
            onChange={(v) => engine.setMetronome({ volume: v })}
            readout={`${Math.round(s.metronome.volume * 100)} %`}
            testId="metronome-volume"
          />
        </Row>
        <Row label="Count-in">
          <Segmented
            label="Count-in bars"
            value={s.metronome.countInBars}
            onChange={(v) => engine.setMetronome({ countInBars: v })}
            options={[
              { value: 0, label: 'Off' },
              { value: 1, label: '1 bar' },
              { value: 2, label: '2 bars' },
            ]}
            testId="count-in"
          />
        </Row>
      </Section>

      <Section icon={<AudioLines size={13} />} title="Guide tone">
        <Row label="Melody">
          <ToggleButton on={s.guide.enabled} onChange={(on) => engine.setGuide({ enabled: on })} title="Guide tone (G)" testId="guide-toggle">
            Play melody
          </ToggleButton>
          {s.loaded && !hasMelody && (
            <span className={styles.hint} data-testid="guide-hint">
              No melody yet
            </span>
          )}
        </Row>
        <Row label="Volume">
          <Slider
            label="Guide tone volume"
            min={0}
            max={1}
            step={0.01}
            value={s.guide.volume}
            resetValue={0.35}
            onChange={(v) => engine.setGuide({ volume: v })}
            readout={`${Math.round(s.guide.volume * 100)} %`}
            testId="guide-volume"
          />
        </Row>
      </Section>

      <Section icon={<Repeat size={13} />} title="Loop">
        <Row label="Loop">
          <ToggleButton on={s.loopEnabled} onChange={() => toggleLoop(engine)} title="Loop playback (L)" disabled={!s.loaded} testId="loop-toggle">
            {s.loop ? `${formatTime(s.loop.start)} – ${formatTime(s.loop.end)}` : 'Whole song'}
          </ToggleButton>
        </Row>
        <Row label="">
          <SmallButton
            onClick={() => selection && engine.setLoop({ start: selection.start, end: selection.end })}
            disabled={!selection || !s.loaded}
            title="Loop the current selection"
            testId="loop-from-selection"
          >
            Use selection
          </SmallButton>
          <SmallButton onClick={() => engine.setLoop(null)} disabled={!s.loop} title="Clear the loop range" testId="loop-clear">
            Clear
          </SmallButton>
        </Row>
      </Section>
      {s.error && (
        <div className={styles.error} role="alert" data-testid="playback-error">
          {s.error}
        </div>
      )}
    </div>
  );
}

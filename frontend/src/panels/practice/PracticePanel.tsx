/**
 * Practice panel (docs/spec.md §9): sing with a pitch lane, play piano with a
 * MIDI keyboard, or strum guitar chords into the microphone, scored live
 * against the same arrangement the Sheet shows.
 */
import clsx from 'clsx';
import { ChartColumn, Flame, Guitar, Hourglass, Mic, Music2, Piano } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import '../../practice/commands';
import { formatCents, midiName } from '../../practice/music';
import { formatPercent } from '../../practice/scoring/results';
import { TOLERANCE_CENTS, type Tolerance } from '../../practice/scoring/sing';
import type { HandFilter } from '../../practice/scoring/piano';
import { practice } from '../../practice/session';
import { MODE_LABEL, MODE_STEM, modeForInstrument, type PracticeMode } from '../../practice/targets';
import { formatTime } from '../../score/timemap';
import { useInterpretation } from '../../state/interpretation';
import { selectSelectedScore, useLibrary } from '../../state/library';
import { usePractice } from '../../state/practice';
import { ChordView } from './ChordView';
import { Segmented, Sep, Slider } from './controls';
import { PianoRoll } from './PianoRoll';
import { ResultsPane } from './ResultsPane';
import { SetupBar } from './SetupBar';
import { SingLane } from './SingLane';
import './practice.css';

const MODE_ICON: Record<PracticeMode, typeof Mic> = { sing: Mic, piano: Piano, guitar: Guitar };

/**
 * True while the element has a size. Docks keep hidden tabs mounted with
 * display: none; the session should not keep the microphone open for them.
 */
function useVisible(ref: RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setVisible(r.width > 0 && r.height > 0);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return visible;
}

export default function PracticePanel() {
  const rootRef = useRef<HTMLDivElement>(null);
  const visible = useVisible(rootRef);
  useEffect(() => (visible ? practice.attachView() : undefined), [visible]);
  useSyncExternalStore(practice.subscribe, practice.getVersion);
  const mode = useInterpretation((s) => modeForInstrument(s.instrument));
  const selectedId = useLibrary((s) => s.selectedId);
  const score = useLibrary(selectSelectedScore);
  const scoreLoading = useLibrary((s) => (s.selectedId ? !!s.scoreLoading[s.selectedId] : false));
  const resultsOpen = usePractice((s) => s.resultsOpen);

  let body;
  if (!selectedId) {
    body = <Empty icon={<Music2 size={28} />} title="No song selected" text="Select a song in Files to practice it." />;
  } else if (!score) {
    body = (
      <Empty
        icon={<Music2 size={28} />}
        title={scoreLoading ? 'Loading the score…' : 'No score yet'}
        text={scoreLoading ? '' : 'Practice opens once the analysis has produced a score for this song.'}
      />
    );
  } else if (!mode) {
    body = (
      <Empty
        icon={<Music2 size={28} />}
        title="Bass practice is not available yet"
        text="Practice mode scores singing, piano (MIDI keyboard) and guitar chords."
      >
        <ModeSwitch mode={null} />
      </Empty>
    );
  } else if (practice.arrangeError) {
    body = <Empty icon={<Music2 size={28} />} title="Could not build the arrangement" text={practice.arrangeError} />;
  } else if (mode === 'sing') body = <SingLane />;
  else if (mode === 'piano') body = <PianoRoll />;
  else body = <ChordView />;

  return (
    <div ref={rootRef} className="otp" data-testid="practice-panel" data-mode={mode ?? 'none'}>
      <Toolbar mode={mode} hasScore={!!score} />
      <SetupBar mode={mode} />
      <div className="otp-body">
        <div className="otp-main">{body}</div>
        {resultsOpen && mode && score ? <ResultsPane mode={mode} /> : null}
      </div>
      <StatusLine mode={mode} />
    </div>
  );
}

function Empty(props: { icon: ReactNode; title: string; text: string; children?: ReactNode }) {
  return (
    <div className="otp-empty" data-testid="practice-empty">
      <div className="otp-empty-inner">
        <span style={{ color: 'var(--ot-text-faint)' }}>{props.icon}</span>
        <div className="otp-empty-title">{props.title}</div>
        {props.text ? <div>{props.text}</div> : null}
        {props.children}
      </div>
    </div>
  );
}

function ModeSwitch({ mode }: { mode: PracticeMode | null }) {
  return (
    <Segmented<PracticeMode>
      className="otp-seg--mode"
      label="Practice mode"
      value={mode}
      onChange={(m) => practice.setMode(m)}
      options={(['sing', 'piano', 'guitar'] as PracticeMode[]).map((m) => {
        const Icon = MODE_ICON[m];
        return {
          value: m,
          title: m === 'sing' ? 'Sing the melody (microphone)' : m === 'piano' ? 'Play piano on a MIDI keyboard' : 'Strum guitar chords (microphone)',
          label: (
            <>
              <Icon size={13} />
              <span className="otp-seg-label">{MODE_LABEL[m]}</span>
            </>
          ),
        };
      })}
    />
  );
}

function Toolbar({ mode, hasScore }: { mode: PracticeMode | null; hasScore: boolean }) {
  const phase = usePractice((s) => s.phase);
  const tolerance = usePractice((s) => s.tolerance);
  const hand = usePractice((s) => s.hand);
  const waitMode = usePractice((s) => s.waitMode);
  const partLevel = usePractice((s) => s.partLevel);
  const resultsOpen = usePractice((s) => s.resultsOpen);
  const setSettings = usePractice((s) => s.setSettings);
  const live = usePractice((s) => s.live);
  const engineLoaded = useEngineState((s) => s.loaded);
  const loopKey = useEngineState((s) => (s.loopEnabled && s.loop ? `${s.loop.start}-${s.loop.end}` : ''));
  const running = phase !== 'idle';
  const looped = loopKey ? practice.loopedSection() : -1;
  const sections = practice.sections;
  const canStart = !!mode && hasScore && engineLoaded && practice.scorableCount() > 0;

  return (
    <div className="otp-bar" data-testid="practice-toolbar">
      <ModeSwitch mode={mode} />
      <Sep />
      <button
        type="button"
        className={clsx('otp-btn otp-btn--record', running && 'is-live')}
        data-testid="practice-start"
        disabled={!running && !canStart}
        title={`${running ? 'Stop practice' : 'Start practice'} (⇧P)${!running && !canStart ? `: ${practice.blocker() ?? ''}` : ''}`}
        onClick={() => void practice.toggle()}
      >
        <span className="otp-dot" />
        {running ? 'Stop' : 'Practice'}
      </button>
      {sections.length > 1 || (sections.length === 1 && sections[0].label !== 'Whole song') ? (
        <select
          className="otp-select otp-select--section"
          aria-label="Section to practice"
          data-testid="practice-section"
          value={looped >= 0 ? String(looped) : 'all'}
          onChange={(e) => {
            const v = e.currentTarget.value;
            void practice.practiceSection(v === 'all' ? null : Number(v));
          }}
        >
          <option value="all">Whole song</option>
          {sections.map((s, i) => (
            <option key={i} value={String(i)}>
              Loop: {s.label} ({formatTime(s.start, 0)})
            </option>
          ))}
        </select>
      ) : null}
      {mode ? <Sep /> : null}
      {mode === 'sing' ? (
        <div className="otp-group">
          <span className="otp-label otp-hide-narrow">Tolerance</span>
          <Segmented<Tolerance>
            label="Pitch tolerance"
            value={tolerance}
            onChange={(t) => setSettings({ tolerance: t })}
            options={(['easy', 'normal', 'strict'] as Tolerance[]).map((t) => ({
              value: t,
              label: t.charAt(0).toUpperCase() + t.slice(1),
              title: `±${TOLERANCE_CENTS[t]} cents`,
            }))}
          />
        </div>
      ) : null}
      {mode === 'piano' ? (
        <div className="otp-group">
          <span className="otp-label otp-hide-narrow">Hand</span>
          <Segmented<HandFilter>
            label="Hand to practice"
            value={hand}
            onChange={(h) => setSettings({ hand: h })}
            options={[
              { value: 'left', label: 'Left', title: 'Left hand only (right-hand notes are shown, not scored)' },
              { value: 'both', label: 'Both' },
              { value: 'right', label: 'Right', title: 'Right hand only (left-hand notes are shown, not scored)' },
            ]}
          />
          <button
            type="button"
            className="otp-btn"
            aria-pressed={waitMode}
            data-testid="practice-wait"
            title="Wait mode: the song stops at each note until you play it"
            onClick={() => setSettings({ waitMode: !waitMode })}
          >
            <Hourglass size={12} />
            Wait
          </button>
        </div>
      ) : null}
      {mode === 'guitar' && practice.capo > 0 ? (
        <span className="otp-label" title="Chord shapes are shown for the capo position the Interpretation panel chose">
          Capo <span className="otp-value">{practice.capo}</span>
        </span>
      ) : null}
      {mode ? (
        <div className="otp-group" title={`Level of the original ${MODE_STEM[mode]} part while you practice (needs separated stems)`}>
          <span className="otp-label otp-hide-narrow" style={{ textTransform: 'capitalize' }}>
            {MODE_STEM[mode]}
          </span>
          <Slider
            value={Math.round(partLevel[mode] * 100)}
            min={0}
            max={100}
            width={70}
            label={`${MODE_STEM[mode]} level while practicing`}
            onChange={(v) => setSettings({ partLevel: { ...partLevel, [mode]: v / 100 } })}
          />
          <span className="otp-value" style={{ width: 32, fontSize: 'var(--ot-font-size-sm)' }}>
            {Math.round(partLevel[mode] * 100)}%
          </span>
        </div>
      ) : null}
      <span className="otp-spacer" />
      {mode ? (
        <div className="otp-readout" title="Accuracy of this take">
          {live.streak >= 5 ? (
            <span className="otp-readout-sub" style={{ color: 'var(--ot-warn)' }}>
              <Flame size={12} style={{ verticalAlign: -2 }} /> {live.streak}
            </span>
          ) : null}
          <span className="otp-readout-sub otp-hide-narrow" data-testid="practice-live-detail">
            {live.judged > 0 ? live.detail : running ? 'Listening…' : ''}
          </span>
          <span className={clsx('otp-readout-big', live.accuracy === null && 'is-empty')} data-testid="practice-accuracy">
            {formatPercent(live.accuracy)}
          </span>
        </div>
      ) : null}
      <button
        type="button"
        className="otp-btn otp-btn--icon"
        aria-pressed={resultsOpen}
        title="Results and sections"
        data-testid="practice-results-toggle"
        onClick={() => setSettings({ resultsOpen: !resultsOpen })}
      >
        <ChartColumn size={14} />
      </button>
    </div>
  );
}

function StatusLine({ mode }: { mode: PracticeMode | null }) {
  const phase = usePractice((s) => s.phase);
  const notice = usePractice((s) => s.notice);
  const mic = usePractice((s) => s.mic);
  const best = usePractice((s) => s.best);
  const waitingFor = usePractice((s) => s.waitingFor);
  const playing = useEngineState((s) => s.playing);
  const audioLoaded = useEngineState((s) => s.loaded);
  const pitchRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (mode !== 'sing') return;
    let last = '';
    let lastAt = 0;
    return subscribeFrame((_t, now) => {
      if (now - lastAt < 80) return;
      lastAt = now;
      const lp = practice.livePitch;
      const text =
        lp && now - lp.at < 250
          ? `${midiName(Math.round(lp.midi))} ${lp.hz.toFixed(1)} Hz${lp.hasTarget ? ` · ${formatCents(lp.cents)} from ${midiName(lp.reference)}` : ''}`
          : '—';
      if (text !== last && pitchRef.current) {
        pitchRef.current.textContent = text;
        last = text;
      }
    });
  }, [mode]);

  let status: ReactNode;
  if (phase === 'waiting' && waitingFor) status = <span className="otp-value">Waiting for {waitingFor.map((m) => midiName(m)).join(' ')}</span>;
  else if (phase === 'running') status = playing ? <span className="otp-ok">● Practicing</span> : <span className="otp-warn">Paused</span>;
  else {
    const blocker = mode ? practice.blocker() : null;
    status = <span>{blocker ?? 'Ready'}</span>;
  }

  return (
    <div className="otp-status" data-testid="practice-status">
      <span className="otp-status-main">
        {status}
        {notice ? (
          <span className="otp-warn otp-notice" title={notice} data-testid="practice-notice">
            · {notice}
          </span>
        ) : null}
      </span>
      {mode === 'sing' ? (
        <span>
          Pitch{' '}
          <span ref={pitchRef} className="otp-mono" data-testid="practice-pitch-readout">
            —
          </span>
        </span>
      ) : null}
      <span className="otp-spacer" />
      {best?.overall ? <span>Best {formatPercent(best.overall.accuracy)}</span> : null}
      {mic.status === 'open' && mode !== 'piano' ? (
        <span title={mic.degraded ? 'Recording without an AudioWorklet: timing is less precise' : undefined}>
          {mic.label ?? 'Microphone'}
          {mic.sampleRate ? ` · ${(mic.sampleRate / 1000).toFixed(1)} kHz` : ''}
          {mic.degraded ? ' · degraded' : ''}
        </span>
      ) : null}
      {audioLoaded ? null : <span className="otp-dim">No audio loaded</span>}
    </div>
  );
}

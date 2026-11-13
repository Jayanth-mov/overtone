/**
 * Guitar chords mode: an upcoming-chord strip with diagrams, a scrolling chord
 * timeline with your strum activity under it, and a live pitch-class meter
 * showing which tones of the current chord the microphone hears.
 */
import clsx from 'clsx';
import { Check, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { engine } from '../../audio/engine';
import { subscribeFrame } from '../../audio/hooks';
import { pitchClassName } from '../../practice/music';
import { checkChord, CHORD_CHECK_DEFAULTS } from '../../practice/scoring/chroma';
import type { ChordTarget } from '../../practice/scoring/guitar';
import { practice } from '../../practice/session';
import { usePractice } from '../../state/practice';
import { drawGridAndRuler, drawPlayhead, roundRect, useLaneCanvas, withAlpha, type DrawContext } from './canvas';
import { ChordDiagram } from './ChordDiagram';
import { ZoomButtons } from './ZoomButtons';

const GATE_DB = -50;
const RULER = 20;
const LEFT = 8;
const PLAYHEAD_AT = 0.22;

/** Re-render when the key computed each frame changes. */
function useFrameKey(compute: () => string): string {
  const fn = useRef(compute);
  fn.current = compute;
  const [key, setKey] = useState(compute);
  useEffect(
    () =>
      subscribeFrame(() => {
        const k = fn.current();
        setKey((prev) => (prev === k ? prev : k));
      }),
    [],
  );
  return key;
}

/** Index of the chord sounding at `time` (or of the next one to come), or -1 after the last. */
function currentChord(targets: readonly ChordTarget[], time: number): number {
  for (let i = 0; i < targets.length; i++) if (targets[i].end > time) return i;
  return -1;
}

function stripKey(): string {
  const time = engine.getTime();
  const i = currentChord(practice.chordTargets, time);
  const g = practice.guitarScorer;
  const st = g ? g.chords.slice(Math.max(0, i - 1), i + 7).map((c) => c.status[0]).join('') : '';
  // Countdown text changes in 0.1 s steps.
  const next = i >= 0 ? practice.chordTargets[i].start - time : 0;
  return `${practice.getVersion()}|${i}|${st}|${next > 0 ? Math.ceil(next * 10) : 0}`;
}

/** Height of an element, kept up to date. */
function useHeight<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setHeight(el.getBoundingClientRect().height);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, height];
}

export function ChordView() {
  useFrameKey(stripKey);
  const [rootRef, height] = useHeight<HTMLDivElement>();
  // In a short docked panel the strip shrinks so the timeline and meter keep room.
  const compact = height > 0 && height < 420;
  const targets = practice.chordTargets;
  const scorer = practice.guitarScorer;
  const capo = practice.capo;
  const time = engine.getTime();
  const i = currentChord(targets, time);
  const cards: number[] = [];
  if (i >= 0) {
    if (i > 0) cards.push(i - 1);
    for (let k = i; k < targets.length && cards.length < 7; k++) cards.push(k);
  }
  const timeline = useLaneCanvas(drawTimeline);

  return (
    <div ref={rootRef} className={clsx('otp-guitar', compact && 'is-compact')} data-testid="practice-guitar">
      <div className="otp-strip" data-testid="practice-chord-strip">
        {cards.length === 0 ? (
          <div className="otp-label" style={{ padding: 8 }}>
            {targets.length ? 'End of the song' : 'No chords to play'}
          </div>
        ) : (
          cards.map((k) => {
            const t = targets[k];
            const st = scorer?.chords[k]?.status ?? 'pending';
            const isCurrent = k === i;
            const until = t.start - time;
            return (
              <div
                key={k}
                className={clsx(
                  'otp-chordcard',
                  isCurrent && 'is-current',
                  st === 'pass' && 'is-pass',
                  st === 'fail' && 'is-fail',
                )}
                data-status={st}
                data-chord={t.symbol}
              >
                <div className="otp-chordcard-name">{t.shape}</div>
                <div className="otp-chordcard-sub">
                  {capo > 0 && t.shape !== t.symbol ? `sounds ${t.symbol}` : ' '}
                </div>
                <ChordDiagram
                  symbol={t.shape}
                  fingering={t.diagram}
                  width={compact ? (isCurrent ? 62 : 52) : isCurrent ? 84 : 70}
                  capo={isCurrent ? capo : 0}
                />
                <div className="otp-chordcard-status">
                  {!t.scored ? (
                    <span className="otp-dim">not scored</span>
                  ) : st === 'pass' ? (
                    <span className="otp-ok">
                      <Check size={11} style={{ verticalAlign: -2 }} /> clean
                    </span>
                  ) : st === 'fail' ? (
                    <span className="otp-error">
                      <X size={11} style={{ verticalAlign: -2 }} /> {scorer?.chords[k]?.heard ? 'wrong' : 'not played'}
                    </span>
                  ) : isCurrent ? (
                    <span className="otp-value">now</span>
                  ) : until > 0 ? (
                    <span className="otp-dim">in {until < 10 ? until.toFixed(1) : Math.round(until)} s</span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
      <div className="otp-guitar-main">
        <div className="otp-lane">
          <canvas ref={timeline} />
          <ZoomButtons mode="guitar" />
        </div>
        <ChromaPanel />
      </div>
    </div>
  );
}

function drawTimeline(dc: DrawContext): void {
  const { g, w, h, time, palette: P } = dc;
  const pps = usePractice.getState().pxPerSec.guitar;
  const targets = practice.chordTargets;
  const scorer = practice.guitarScorer;
  g.fillStyle = P['editor-bg'];
  g.fillRect(0, 0, w, h);
  const playX = LEFT + (w - LEFT) * PLAYHEAD_AT;
  const x = (song: number) => playX + (song - time) * pps;
  const t0 = time - (playX - LEFT) / pps;
  const t1 = time + (w - playX) / pps;
  const laneTop = RULER + 8;
  const blockH = Math.min(56, Math.max(28, (h - RULER) * 0.36));
  const envTop = laneTop + blockH + 10;
  const envBottom = h - 8;

  drawGridAndRuler(dc, {
    bars: practice.score?.bars ?? [],
    sections: practice.sections,
    x,
    t0,
    t1,
    left: LEFT,
    top: 0,
    rulerH: RULER,
    bottom: h,
  });

  g.textBaseline = 'middle';
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (t.end < t0 || t.start > t1) continue;
    const st = scorer?.chords[i]?.status ?? 'pending';
    const x0 = x(t.start) + 1;
    const x1 = x(t.end) - 1;
    if (x1 - x0 < 2) continue;
    const active = t.start <= time && time < t.end;
    roundRect(g, x0, laneTop, x1 - x0, blockH, 3);
    let fill = P['lane-chord'];
    if (st === 'pass') fill = withAlpha(P['note-hit'], 0.55);
    else if (st === 'fail') fill = withAlpha(P['note-miss'], 0.5);
    else if (!t.scored) fill = withAlpha(P['lane-chord'], 0.5);
    g.fillStyle = fill;
    g.fill();
    if (active) {
      g.strokeStyle = P['accent'];
      g.lineWidth = 1.5;
      g.stroke();
      g.lineWidth = 1;
    }
    g.save();
    g.beginPath();
    g.rect(x0, laneTop, x1 - x0, blockH);
    g.clip();
    g.fillStyle = t.scored ? P['lane-chord-text'] : P['text-faint'];
    g.font = `600 ${blockH > 40 ? 15 : 12}px ${P['font']}`;
    g.fillText(t.shape, x0 + 6, laneTop + blockH / 2 - (practice.capo && t.shape !== t.symbol ? 6 : 0));
    if (practice.capo && t.shape !== t.symbol) {
      g.font = `10px ${P['font']}`;
      g.fillStyle = P['text-dim'];
      g.fillText(t.symbol, x0 + 6, laneTop + blockH / 2 + 9);
    }
    g.restore();
  }

  // Strum activity: input level per analysis frame, green when it matched the chord.
  g.fillStyle = withAlpha(P['text'], 0.03);
  g.fillRect(LEFT, envTop, w - LEFT, envBottom - envTop);
  g.fillStyle = P['text-faint'];
  g.font = `9px ${P['font']}`;
  g.fillText('input', LEFT + 4, envTop + 7);
  const envH = envBottom - envTop;
  const bw = Math.max(1.5, 0.04 * pps - 1);
  practice.strumTrace.forEach((song, levelDb, ok) => {
    if (song < t0 || song > time + 0.1 || !Number.isFinite(levelDb)) return;
    const v = Math.max(0, Math.min(1, (levelDb + 70) / 60));
    const bh = v * envH;
    g.fillStyle = ok ? P['note-hit'] : levelDb >= GATE_DB ? P['live-pitch'] : P['text-faint'];
    g.fillRect(x(song) - bw / 2, envBottom - bh, bw, bh);
  });

  drawPlayhead(dc, playX, 0, h, RULER);
}

/** Live pitch-class meter for the chord at the playhead. */
function ChromaPanel() {
  const ref = useLaneCanvas(drawChroma);
  const key = useFrameKey(() => {
    const i = currentChord(practice.chordTargets, engine.getTime());
    const t = i >= 0 ? practice.chordTargets[i] : null;
    if (!t || !t.scored) return 'none';
    if (!practice.mic.isOpen) return 'nomic';
    if (practice.chromaLevelDb < GATE_DB) return `quiet|${t.shape}`;
    const res = checkChord(practice.chroma, t.pcs, { root: t.root });
    return `check|${t.shape}|${res.pass ? 'ok' : `${res.missing.join(',')}/${res.foreign.join(',')}`}`;
  });
  // Keys: 'none' | 'nomic' | 'quiet|<shape>' | 'check|<shape>|ok' | 'check|<shape>|<missing>/<foreign>'
  const [state, shape = '', detail = ''] = key.split('|');
  let msg: ReactNode = null;
  if (state === 'none') msg = <span className="otp-dim">No chord</span>;
  else if (state === 'nomic') msg = <span className="otp-warn">Microphone off</span>;
  else if (state === 'quiet') msg = <span className="otp-dim">Strum {shape}…</span>;
  else if (detail === 'ok')
    msg = (
      <span className="otp-ok">
        <Check size={12} style={{ verticalAlign: -2 }} /> {shape} sounds right
      </span>
    );
  else {
    const [missing, foreign] = detail.split('/');
    const names = (s: string) =>
      s
        .split(',')
        .filter(Boolean)
        .map((pc) => pitchClassName(Number(pc)))
        .join(' ');
    msg = (
      <span className="otp-warn">
        {missing ? `missing ${names(missing)}` : ''}
        {missing && foreign ? ' · ' : ''}
        {foreign ? `extra ${names(foreign)}` : ''}
      </span>
    );
  }
  return (
    <div className="otp-chroma" data-testid="practice-chroma">
      <div className="otp-chroma-head">
        <span className="otp-label">Heard pitch classes</span>
        <span className="otp-chroma-verdict" data-testid="practice-chroma-verdict">
          {msg}
        </span>
      </div>
      <div className="otp-chroma-body">
        <canvas ref={ref} />
      </div>
    </div>
  );
}

function drawChroma(dc: DrawContext): void {
  const { g, w, h, palette: P, now, time } = dc;
  g.fillStyle = P['bg-panel-alt'];
  g.fillRect(0, 0, w, h);
  const i = currentChord(practice.chordTargets, time);
  const t = i >= 0 ? practice.chordTargets[i] : null;
  const chord = new Set(t?.pcs ?? []);
  const fresh = practice.mic.isOpen && now - practice.chromaAt < 500;
  const loud = fresh && practice.chromaLevelDb >= GATE_DB;
  const res = t && loud ? checkChord(practice.chroma, t.pcs, { root: t.root }) : null;
  const foreign = new Set(res?.foreign ?? []);
  const padX = 10;
  const top = 12;
  const labelH = 30;
  const bottom = h - labelH;
  const slot = (w - padX * 2) / 12;
  const bw = slot * 0.62;
  const yOf = (v: number) => bottom - v * (bottom - top);
  // Threshold guides.
  for (const [v, col] of [
    [CHORD_CHECK_DEFAULTS.presentThreshold, P['grid-strong']],
    [CHORD_CHECK_DEFAULTS.foreignThreshold, withAlpha(P['note-miss'], 0.35)],
  ] as [number, string][]) {
    g.strokeStyle = col;
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(padX, Math.round(yOf(v)) + 0.5);
    g.lineTo(w - padX, Math.round(yOf(v)) + 0.5);
    g.stroke();
  }
  g.setLineDash([]);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let pc = 0; pc < 12; pc++) {
    const cx = padX + slot * (pc + 0.5);
    const v = loud ? practice.chroma[pc] : 0;
    const inChord = chord.has(pc);
    // Slot background: chord tones get a lane.
    g.fillStyle = inChord ? withAlpha(P['accent'], 0.12) : withAlpha(P['text'], 0.025);
    g.fillRect(cx - bw / 2, top, bw, bottom - top);
    const col = inChord
      ? v >= CHORD_CHECK_DEFAULTS.presentThreshold
        ? P['note-hit']
        : P['text-faint']
      : foreign.has(pc)
        ? P['note-miss']
        : P['text-dim'];
    g.fillStyle = col;
    g.fillRect(cx - bw / 2, yOf(v), bw, bottom - yOf(v));
    g.font = `${inChord ? '600 ' : ''}10px ${P['font']}`;
    g.fillStyle = inChord ? P['text-strong'] : P['text-faint'];
    g.fillText(pitchClassName(pc, t ? /b/.test(t.symbol) : false), cx, bottom + 10);
    if (t && pc === t.root) {
      g.fillStyle = P['accent'];
      g.fillRect(cx - 3, bottom + 20, 6, 2);
    }
  }
  g.textAlign = 'left';
}

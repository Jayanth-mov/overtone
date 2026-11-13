/**
 * Piano mode: a horizontal piano roll with a keyboard on the left. Notes
 * travel right-to-left into the playhead; the keyboard lights up with what you
 * press (green perfect, yellow good, red wrong/extra). Wait mode shows the
 * keys the song is waiting for.
 */
import { Hourglass } from 'lucide-react';
import { useRef } from 'react';
import { isBlackKey, midiName } from '../../practice/music';
import type { PlayedKind } from '../../practice/scoring/piano';
import { practice } from '../../practice/session';
import { usePractice } from '../../state/practice';
import { drawGridAndRuler, drawPlayhead, roundRect, useLaneCanvas, withAlpha, type DrawContext, type Palette } from './canvas';
import { ZoomButtons } from './ZoomButtons';

const KEYS_W = 66;
const RULER = 20;
const PLAYHEAD_AT = 0.16;

interface KeyView {
  lo: number;
  hi: number;
}

export function PianoRoll() {
  const view = useRef<KeyView | null>(null);
  const ref = useLaneCanvas((dc) => drawRoll(dc, view));
  const waitingFor = usePractice((s) => s.waitingFor);
  return (
    <div className="otp-lane" data-testid="practice-piano-roll">
      <canvas ref={ref} />
      {waitingFor && waitingFor.length > 0 ? (
        <div className="otp-overlay otp-banner" data-testid="practice-waiting">
          <Hourglass size={12} style={{ verticalAlign: -2, marginRight: 6 }} />
          Waiting for {waitingFor.map((m) => midiName(m)).join(' ')}
        </div>
      ) : null}
      <ZoomButtons mode="piano" />
    </div>
  );
}

function flashColor(kind: PlayedKind, P: Palette): string {
  switch (kind) {
    case 'perfect':
      return P['meter-green'];
    case 'good':
      return P['meter-yellow'];
    case 'wrong':
    case 'extra':
      return P['note-miss'];
    default:
      return P['text-dim'];
  }
}

function drawRoll(dc: DrawContext, view: { current: KeyView | null }): void {
  const { g, w, h, time, palette: P, now } = dc;
  const ps = usePractice.getState();
  const pps = ps.pxPerSec.piano;
  const targets = practice.pianoTargets;
  const matcher = practice.pianoMatcher;
  const score = practice.score;

  g.fillStyle = P['editor-bg'];
  g.fillRect(0, 0, w, h);

  const playX = KEYS_W + (w - KEYS_W) * PLAYHEAD_AT;
  const x = (song: number) => playX + (song - time) * pps;
  const t0 = time - (playX - KEYS_W) / pps;
  const t1 = time + (w - playX) / pps;

  // Key range: the notes around the visible window (a whole song can span
  // five octaves, which would make every key a sliver in a docked panel),
  // padded, at least two octaves, eased so the keyboard glides.
  let lo = Infinity;
  let hi = -Infinity;
  for (const t of targets) {
    if (t.end < t0 - 3 || t.start > t1 + 3) continue;
    lo = Math.min(lo, t.midi);
    hi = Math.max(hi, t.midi);
  }
  if (!Number.isFinite(lo)) {
    lo = targets.length ? Math.min(...targets.map((t) => t.midi)) : 60;
    hi = targets.length ? Math.max(...targets.map((t) => t.midi)) : 71;
  }
  // Show keys being held near the part.
  for (const m of practice.pressed.keys()) {
    if (m < lo && m >= lo - 12) lo = m;
    if (m > hi && m <= hi + 12) hi = m;
  }
  lo -= 2;
  hi += 2;
  if (hi - lo + 1 < 24) {
    const mid = (lo + hi) / 2;
    lo = Math.round(mid - 12);
    hi = lo + 23;
  }
  lo = Math.max(21, lo);
  hi = Math.min(108, hi);
  const v = view.current ?? { lo, hi };
  v.lo += (lo - v.lo) * 0.08;
  v.hi += (hi - v.hi) * 0.08;
  view.current = v;
  const rowH = (h - RULER) / (v.hi - v.lo + 1);
  const rowTop = (m: number) => RULER + (v.hi - m) * rowH;
  lo = Math.max(21, Math.floor(v.lo) - 1);
  hi = Math.min(108, Math.ceil(v.hi) + 1);

  // Row shading.
  g.save();
  g.beginPath();
  g.rect(0, RULER, w, h - RULER);
  g.clip();
  for (let m = lo; m <= hi; m++) {
    if (isBlackKey(m)) {
      g.fillStyle = withAlpha(P['text'], 0.03);
      g.fillRect(KEYS_W, rowTop(m), w - KEYS_W, rowH);
    }
    if (m % 12 === 0) {
      g.strokeStyle = P['grid-strong'];
      g.beginPath();
      g.moveTo(KEYS_W, Math.round(rowTop(m) + rowH) + 0.5);
      g.lineTo(w, Math.round(rowTop(m) + rowH) + 0.5);
      g.stroke();
    }
  }

  g.restore();

  drawGridAndRuler(dc, {
    bars: score?.bars ?? [],
    sections: practice.sections,
    x,
    t0,
    t1,
    left: KEYS_W,
    top: 0,
    rulerH: RULER,
    bottom: h,
  });

  // Notes.
  g.save();
  g.beginPath();
  g.rect(KEYS_W, RULER, w - KEYS_W, h - RULER);
  g.clip();
  g.font = `9px ${P['font']}`;
  g.textBaseline = 'middle';
  const inset = rowH > 6 ? 1 : 0;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (t.end < t0 || t.start > t1 || t.midi < lo || t.midi > hi) continue;
    const st = matcher?.notes[i];
    const status = st?.status ?? 'pending';
    const handCol = t.hand === 'L' ? P['stem-bass'] : P['stem-piano'];
    const x0 = x(t.start);
    const x1 = Math.max(x0 + 3, x(t.end) - 1);
    const top = rowTop(t.midi) + inset;
    const hh = Math.max(2, rowH - inset * 2);
    roundRect(g, x0, top, x1 - x0, hh, 2);
    let fill = handCol;
    let alpha = 0.9;
    if (status === 'unscored') alpha = 0.22;
    else if (status === 'perfect') fill = P['meter-green'];
    else if (status === 'good') fill = P['meter-yellow'];
    else if (status === 'miss') {
      fill = P['note-miss'];
      alpha = 0.75;
    } else if (status === 'skipped') fill = P['note-pending'];
    else if (t.start < time - 0.15) alpha = 0.45;
    g.fillStyle = withAlpha(fill, alpha);
    g.fill();
    if (status === 'pending' && t.start <= time + 0.05 && time < t.end) {
      g.strokeStyle = P['text-strong'];
      g.lineWidth = 1;
      g.stroke();
    }
    if (rowH >= 10 && x1 - x0 > 26 && status !== 'unscored') {
      g.fillStyle = withAlpha(P['editor-bg'], 0.85);
      g.fillText(midiName(t.midi), x0 + 3, top + hh / 2);
    }
  }
  // Wrong and extra key presses.
  if (matcher) {
    for (const p of matcher.played) {
      if (p.kind !== 'wrong' && p.kind !== 'extra') continue;
      if (p.song < t0 || p.song > t1 || p.midi < lo || p.midi > hi) continue;
      const cx = x(p.song);
      const cy = rowTop(p.midi) + rowH / 2;
      const r = Math.max(2.5, Math.min(5, rowH / 2 - 0.5));
      g.strokeStyle = P['note-miss'];
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(cx - r, cy - r);
      g.lineTo(cx + r, cy + r);
      g.moveTo(cx + r, cy - r);
      g.lineTo(cx - r, cy + r);
      g.stroke();
    }
  }
  g.restore();

  // Keyboard.
  const waiting = new Set(ps.waitingFor ?? []);
  const flashes = new Map<number, PlayedKind>();
  for (const f of practice.flashes) if (now - f.at < 600) flashes.set(f.midi, f.kind);
  const blackW = Math.round(KEYS_W * 0.62);
  g.save();
  g.beginPath();
  g.rect(0, RULER, KEYS_W, h - RULER);
  g.clip();
  g.fillStyle = P['text-strong'];
  g.fillRect(0, RULER, KEYS_W, h - RULER);
  for (let m = lo; m <= hi; m++) {
    const top = rowTop(m);
    const black = isBlackKey(m);
    const pressed = practice.pressed.has(m);
    const flash = flashes.get(m);
    if (black) {
      g.fillStyle = P['bg-inset'];
      g.fillRect(0, top, blackW, rowH);
    } else {
      // Separator between white keys that are not split by a black key.
      const pc = m % 12;
      if (pc === 0 || pc === 5) {
        g.strokeStyle = P['border-strong'];
        g.beginPath();
        g.moveTo(0, Math.round(top + rowH) + 0.5);
        g.lineTo(KEYS_W, Math.round(top + rowH) + 0.5);
        g.stroke();
      } else {
        g.strokeStyle = withAlpha(P['border-strong'], 0.6);
        g.beginPath();
        g.moveTo(blackW, Math.round(top + rowH) + 0.5);
        g.lineTo(KEYS_W, Math.round(top + rowH) + 0.5);
        g.stroke();
      }
    }
    const kw = black ? blackW : KEYS_W;
    if (waiting.has(m)) {
      const pulse = 0.45 + 0.35 * Math.sin(now / 160);
      g.fillStyle = withAlpha(P['accent'], pulse);
      g.fillRect(0, top, kw, rowH);
    }
    if (pressed || flash) {
      g.fillStyle = withAlpha(flash ? flashColor(flash, P) : P['accent'], pressed ? 0.95 : 0.5);
      g.fillRect(0, top + 0.5, kw, Math.max(1, rowH - 1));
    }
    if (m % 12 === 0 && rowH >= 7) {
      g.fillStyle = P['bg-inset'];
      g.font = `${Math.min(10, Math.max(8, rowH))}px ${P['font']}`;
      g.textBaseline = 'middle';
      g.textAlign = 'right';
      g.fillText(midiName(m), KEYS_W - 4, top + rowH / 2);
      g.textAlign = 'left';
    }
  }
  g.restore();
  g.strokeStyle = P['border-strong'];
  g.beginPath();
  g.moveTo(KEYS_W - 0.5, RULER);
  g.lineTo(KEYS_W - 0.5, h);
  g.stroke();
  g.fillStyle = P['ruler-bg'];
  g.fillRect(0, 0, KEYS_W, RULER);

  drawPlayhead(dc, playX, 0, h, RULER);

  if (targets.length === 0) {
    g.fillStyle = P['text-dim'];
    g.font = `12px ${P['font']}`;
    g.textAlign = 'center';
    g.fillText('No piano notes to play', KEYS_W + (w - KEYS_W) / 2, h / 2);
    g.textAlign = 'left';
  }
}

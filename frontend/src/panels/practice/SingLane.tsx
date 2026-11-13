/**
 * Sing mode: a pitch lane scrolling with playback. Target notes are bars at
 * their pitch with lyric syllables; each fills green while you hold it in
 * tune and turns green (hit) or red (miss). The live pitch trace runs into
 * the playhead, folded to the octave of the target so a lower or higher
 * voice still lands on the bars.
 */
import { useRef } from 'react';
import { foldTowards, formatCents, isBlackKey, midiName } from '../../practice/music';
import { DEFAULT_HIT_FRACTION, meanDeviationCents, TOLERANCE_CENTS } from '../../practice/scoring/sing';
import { practice } from '../../practice/session';
import { usePractice } from '../../state/practice';
import { drawGridAndRuler, drawPlayhead, roundRect, useLaneCanvas, withAlpha, type DrawContext } from './canvas';
import { ZoomButtons } from './ZoomButtons';

const GUTTER = 46;
const RULER = 20;
const LYRIC_STRIP = 26;
const PLAYHEAD_AT = 0.3;

interface View {
  lo: number;
  hi: number;
}

export function SingLane() {
  const view = useRef<View | null>(null);
  const ref = useLaneCanvas((dc) => drawSing(dc, view));
  return (
    <div className="otp-lane" data-testid="practice-sing-lane">
      <canvas ref={ref} />
      <ZoomButtons mode="sing" />
    </div>
  );
}

function syllable(text: string | null): string {
  if (!text || text === '_' || text === '-') return '';
  return text.endsWith('-') ? `${text.slice(0, -1)}–` : text;
}

function drawSing(dc: DrawContext, view: { current: View | null }): void {
  const { g, w, h, time, palette: P, now } = dc;
  const ps = usePractice.getState();
  const pps = ps.pxPerSec.sing;
  const tol = TOLERANCE_CENTS[ps.tolerance];
  const targets = practice.singTargets;
  const scorer = practice.singScorer;
  const score = practice.score;

  g.fillStyle = P['editor-bg'];
  g.fillRect(0, 0, w, h);

  const laneTop = RULER;
  const laneBottom = h - LYRIC_STRIP;
  const playX = GUTTER + (w - GUTTER) * PLAYHEAD_AT;
  const x = (song: number) => playX + (song - time) * pps;
  const t0 = time - (playX - GUTTER) / pps;
  const t1 = time + (w - playX) / pps;

  // Pitch range: the notes around the visible window, eased so the view does not jump.
  let lo = Infinity;
  let hi = -Infinity;
  for (const t of targets) {
    if (t.end < t0 - 6 || t.start > t1 + 6) continue;
    lo = Math.min(lo, t.midi);
    hi = Math.max(hi, t.midi);
  }
  if (!Number.isFinite(lo)) {
    if (targets.length) {
      lo = Math.min(...targets.map((t) => t.midi));
      hi = Math.max(...targets.map((t) => t.midi));
    } else {
      lo = 57;
      hi = 72;
    }
  }
  lo -= 3;
  hi += 3;
  if (hi - lo < 14) {
    const mid = (lo + hi) / 2;
    lo = Math.floor(mid - 7);
    hi = lo + 14;
  }
  const v = view.current ?? { lo, hi };
  v.lo += (lo - v.lo) * 0.08;
  v.hi += (hi - v.hi) * 0.08;
  view.current = v;
  const vlo = v.lo;
  const vhi = v.hi;
  const rowH = (laneBottom - laneTop) / (vhi - vlo + 1);
  const y = (m: number) => laneTop + (vhi - m + 0.5) * rowH;

  // Semitone rows: black-key rows shaded, a stronger line under each C.
  g.save();
  g.beginPath();
  g.rect(GUTTER, laneTop, w - GUTTER, laneBottom - laneTop);
  g.clip();
  for (let m = Math.floor(vlo); m <= Math.ceil(vhi); m++) {
    const top = y(m) - rowH / 2;
    if (isBlackKey(m)) {
      g.fillStyle = withAlpha(P['text'], 0.035);
      g.fillRect(GUTTER, top, w - GUTTER, rowH);
    }
    if (m % 12 === 0) {
      g.strokeStyle = P['grid-strong'];
      g.beginPath();
      g.moveTo(GUTTER, Math.round(top + rowH) + 0.5);
      g.lineTo(w, Math.round(top + rowH) + 0.5);
      g.stroke();
    }
  }
  g.restore();

  // Beat grid, bar numbers and sections.
  drawGridAndRuler(dc, {
    bars: score?.bars ?? [],
    sections: practice.sections,
    x,
    t0,
    t1,
    left: GUTTER,
    top: 0,
    rulerH: RULER,
    bottom: laneBottom,
  });

  // Target notes.
  const noteH = Math.max(5, Math.min(16, rowH - 2));
  g.save();
  g.beginPath();
  g.rect(GUTTER, laneTop, w - GUTTER, laneBottom - laneTop);
  g.clip();
  g.font = `11px ${P['font']}`;
  g.textBaseline = 'top';
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (t.end < t0 || t.start > t1) continue;
    const st = scorer?.notes[i];
    const x0 = x(t.start);
    const x1 = Math.max(x0 + 2, x(t.end) - 1);
    const yc = y(t.midi);
    const top = yc - noteH / 2;
    const active = t.start <= time && time < t.end;
    const status = st?.status ?? 'pending';
    roundRect(g, x0, top, x1 - x0, noteH, 3);
    if (status === 'unscored') {
      g.setLineDash([3, 3]);
      g.strokeStyle = P['note-pending'];
      g.stroke();
      g.setLineDash([]);
    } else {
      let fill = P['note-target'];
      let alpha = active ? 1 : 0.78;
      if (status === 'hit') fill = P['note-hit'];
      else if (status === 'miss') fill = P['note-miss'];
      else if (status === 'skipped') fill = P['note-pending'];
      else if (t.end < time - 0.2) alpha = 0.4; // passed without being judged (not practicing)
      g.fillStyle = withAlpha(fill, alpha);
      g.fill();
      // Live progress: how much of the note has been sung in tune so far.
      if (status === 'pending' && st && st.inTolerance > 0 && practice.isRunning) {
        const frac = Math.min(1, st.inTolerance / ((t.end - t.start) * DEFAULT_HIT_FRACTION));
        g.fillStyle = withAlpha(P['note-hit'], 0.85);
        roundRect(g, x0, top + noteH - 3, (x1 - x0) * DEFAULT_HIT_FRACTION * frac, 3, 1);
        g.fill();
      }
      if (active) {
        roundRect(g, x0, top, x1 - x0, noteH, 3);
        g.strokeStyle = withAlpha(P['text-strong'], 0.9);
        g.lineWidth = 1;
        g.stroke();
      }
      // Per-note accuracy: the judged note's average deviation, when the bar has room for it.
      const meanCents = st ? meanDeviationCents(st) : null;
      if ((status === 'hit' || status === 'miss') && meanCents !== null && x1 - x0 >= 44 && noteH >= 10) {
        g.save();
        g.font = `9px ${P['font-mono']}`;
        g.textAlign = 'right';
        g.textBaseline = 'middle';
        g.fillStyle = withAlpha(P['editor-bg'], 0.85);
        g.fillText(formatCents(meanCents), x1 - 4, yc + 0.5);
        g.restore();
      }
    }
    // Syllable under the bar, clipped to the space before the next note.
    const syl = syllable(t.lyric);
    if (syl) {
      const nextX = i + 1 < targets.length ? x(targets[i + 1].start) : w;
      const maxW = Math.max(0, nextX - x0 - 3);
      if (maxW > 8) {
        g.save();
        g.beginPath();
        g.rect(x0, top + noteH, maxW, 16);
        g.clip();
        g.fillStyle = t.end < time ? P['text-dim'] : P['text-strong'];
        g.fillText(syl, x0 + 1, top + noteH + 2);
        g.restore();
      }
    }
  }

  // Live pitch trace.
  const ok = P['note-hit'];
  const live = P['live-pitch'];
  g.lineWidth = 2;
  g.lineJoin = 'round';
  g.lineCap = 'round';
  let have = false;
  let px = 0;
  let py = 0;
  let pm = (vlo + vhi) / 2;
  practice.trace.forEach((song, midi, inTune) => {
    if (song < t0 - 0.2 || song > time + 0.25 || !Number.isFinite(midi)) {
      have = false;
      return;
    }
    const ti = scorer ? scorer.targetAt(song) : -1;
    const ref = ti >= 0 ? targets[ti].midi : have ? pm : (vlo + vhi) / 2;
    const m = foldTowards(midi, ref);
    const cx = x(song);
    const cy = y(m);
    if (have && cx - px < 25 && Math.abs(cy - py) < rowH * 6) {
      g.strokeStyle = inTune ? ok : live;
      g.beginPath();
      g.moveTo(px, py);
      g.lineTo(cx, cy);
      g.stroke();
    }
    have = true;
    px = cx;
    py = cy;
    pm = m;
  });
  g.restore();

  // Gutter with note names.
  g.fillStyle = P['ruler-bg'];
  g.fillRect(0, 0, GUTTER, h);
  g.strokeStyle = P['border-subtle'];
  g.beginPath();
  g.moveTo(GUTTER - 0.5, 0);
  g.lineTo(GUTTER - 0.5, h);
  g.stroke();
  g.save();
  g.beginPath();
  g.rect(0, laneTop, GUTTER, laneBottom - laneTop);
  g.clip();
  g.textBaseline = 'middle';
  g.textAlign = 'right';
  g.font = `10px ${P['font']}`;
  for (let m = Math.floor(vlo); m <= Math.ceil(vhi); m++) {
    const isC = m % 12 === 0;
    if (!isC && (rowH < 12 || isBlackKey(m))) continue;
    g.fillStyle = isC ? P['text'] : P['text-faint'];
    g.fillText(midiName(m), GUTTER - 6, y(m));
  }
  g.restore();
  g.textAlign = 'left';

  drawPlayhead(dc, playX, 0, laneBottom, RULER);

  // Needle: the current sung pitch at the playhead.
  const lp = practice.livePitch;
  if (lp && now - lp.at < 220) {
    const m = foldTowards(lp.midi, lp.reference);
    const cy = Math.max(laneTop + 6, Math.min(laneBottom - 6, y(m)));
    const inTune = lp.hasTarget && Math.abs(lp.cents) <= tol;
    g.fillStyle = inTune ? ok : live;
    g.beginPath();
    g.arc(playX, cy, 5, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = P['editor-bg'];
    g.lineWidth = 1.5;
    g.stroke();
    const label = `${midiName(lp.hasTarget ? lp.reference : Math.round(lp.midi))} ${formatCents(lp.cents)}`;
    g.font = `11px ${P['font-mono']}`;
    const tw = g.measureText(label).width;
    const lx = playX + 10;
    const ly = cy - 9;
    g.fillStyle = withAlpha(P['bg-inset'], 0.88);
    roundRect(g, lx, ly, tw + 10, 18, 3);
    g.fill();
    g.fillStyle = inTune ? ok : P['text-strong'];
    g.textBaseline = 'middle';
    g.fillText(label, lx + 5, ly + 9);
  }

  // Karaoke line at the bottom.
  g.fillStyle = P['ruler-bg'];
  g.fillRect(0, laneBottom, w, LYRIC_STRIP);
  g.strokeStyle = P['border-subtle'];
  g.beginPath();
  g.moveTo(0, laneBottom + 0.5);
  g.lineTo(w, laneBottom + 0.5);
  g.stroke();
  const lines = score?.lyrics ?? [];
  const line =
    lines.find((l) => l.start_s - 0.4 <= time && time < l.end_s + 0.4) ?? lines.find((l) => l.start_s > time && l.start_s - time < 4);
  if (line) {
    g.font = `13px ${P['font']}`;
    g.textBaseline = 'middle';
    const words = line.words.length ? line.words : [{ text: line.text, start_s: line.start_s, end_s: line.end_s, tick: 0, confidence: 1 }];
    const gap = 6;
    const widths = words.map((wd) => g.measureText(wd.text).width);
    const total = widths.reduce((a, b) => a + b, 0) + gap * (words.length - 1);
    let cx = Math.max(GUTTER + 8, (w - total) / 2);
    words.forEach((wd, i) => {
      g.fillStyle = wd.end_s <= time ? P['text-strong'] : wd.start_s <= time ? P['live-pitch'] : P['text-dim'];
      g.fillText(wd.text, cx, laneBottom + LYRIC_STRIP / 2);
      cx += widths[i] + gap;
    });
  }

  if (targets.length === 0) {
    g.fillStyle = P['text-dim'];
    g.font = `12px ${P['font']}`;
    g.textAlign = 'center';
    g.fillText('No melody notes to sing', GUTTER + (w - GUTTER) / 2, (laneTop + laneBottom) / 2);
    g.textAlign = 'left';
  }
}

/**
 * Levels: the master output as a horizontal stereo meter spanning the panel,
 * with a dB scale (−57 … 0 dB, like a pro-audio levels strip), peak-hold lines
 * and latching clip lights (click the meter to reset them).
 */
import { useEffect, useRef } from 'react';
import { engine } from '../../audio/engine';
import { subscribeFrame } from '../../audio/hooks';
import { MeterBallistics, drawBar, fitCanvas, isDisplayed, linearScale, readMeterColors, readMeterFont, type MeterColors } from './meterDraw';
import styles from './LevelsPanel.module.css';

export const LEVELS_FLOOR_DB = -57;
const TICK_STEP_DB = 3;
/** Width reserved on the left for the "dB" / channel labels (CSS px). */
const LABEL_W = 30;
const SCALE = linearScale(LEVELS_FLOOR_DB);
/** Width of the clip lights on the right (CSS px). */
const CLIP_W = 9;
const SCALE_H = 13;

function draw(canvas: HTMLCanvasElement, m: MeterBallistics, colors: MeterColors, font: string): void {
  const fit = fitCanvas(canvas);
  if (!fit) return;
  const { ctx, w, h } = fit;
  ctx.clearRect(0, 0, w, h);
  const showScale = h >= 34;
  const barsH = Math.max(4, (showScale ? h - SCALE_H : h) - 6);
  const gap = barsH >= 14 ? 2 : 1;
  const barH = Math.max(2, Math.floor((barsH - gap) / 2));
  const x0 = LABEL_W;
  const x1 = w - CLIP_W - 4;
  const barW = Math.max(10, x1 - x0);
  const top = 3;

  for (let c = 0; c < 2; c++) {
    const y = top + c * (barH + gap);
    drawBar(ctx, { x: x0, y, w: barW, h: barH, vertical: false }, m.ch[c], colors, SCALE);
    // Clip light.
    ctx.fillStyle = m.ch[c].clip ? colors.clipOn : colors.clipOff;
    ctx.fillRect(x1 + 4, y, CLIP_W, barH);
  }
  // Channel letters.
  if (barH >= 8) {
    ctx.fillStyle = colors.scale;
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText('L', LABEL_W / 2, top + barH / 2);
    ctx.fillText('R', LABEL_W / 2, top + barH + gap + barH / 2);
  }
  if (!showScale) return;
  // Scale: "dB" then −57 … 0 with ticks.
  const sy = top + 2 * barH + gap + 3;
  ctx.font = font;
  ctx.textBaseline = 'top';
  ctx.fillStyle = colors.scale;
  ctx.textAlign = 'left';
  ctx.fillText('dB', 3, sy + 1);
  const minLabelGap = 26;
  let lastLabelX = -Infinity;
  for (let db = LEVELS_FLOOR_DB; db <= 0; db += TICK_STEP_DB) {
    const x = Math.round(x0 + ((db - LEVELS_FLOOR_DB) / -LEVELS_FLOOR_DB) * barW) + 0.5;
    ctx.fillStyle = colors.tick;
    ctx.fillRect(x - 0.5, sy - 2, 1, 3);
    const isLast = db === 0;
    if (x - lastLabelX >= minLabelGap || isLast) {
      if (isLast && x - lastLabelX < minLabelGap * 0.6) continue;
      ctx.fillStyle = colors.scale;
      ctx.textAlign = isLast ? 'right' : 'center';
      ctx.fillText(String(db), isLast ? x + 3 : x, sy + 1);
      lastLabelX = x;
    }
  }
}

export default function LevelsPanel() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const meterRef = useRef(new MeterBallistics());

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let colors = readMeterColors(canvas);
    let font = readMeterFont(canvas);
    const m = meterRef.current;
    let dirty = true;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => (dirty = true)) : null;
    ro?.observe(canvas);
    // Theme changes (e.g. a reloaded stylesheet) refresh the colours.
    const mo = new MutationObserver(() => {
      colors = readMeterColors(canvas);
      font = readMeterFont(canvas);
      dirty = true;
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    const unsub = subscribeFrame((_t, now) => {
      if (!isDisplayed(canvas)) {
        dirty = true; // background tab: no reading or drawing; repaint when shown
        return;
      }
      const changed = m.update(engine.getMasterMeter(), now);
      if (changed || dirty || !m.idle) {
        draw(canvas, m, colors, font);
        dirty = false;
      }
    });
    return () => {
      unsub();
      ro?.disconnect();
      mo.disconnect();
    };
  }, []);

  return (
    <div className={styles.root}>
      <canvas
        ref={canvasRef}
        className={styles.canvas}
        role="meter"
        aria-label="Master output level"
        title="Master output level. Click to reset the peak hold and clip lights."
        onClick={() => meterRef.current.resetClip()}
        data-testid="levels-meter"
      />
    </div>
  );
}

/**
 * Vertical stereo meter for a mixer strip, drawn on the fader's own scale so
 * the fader's dB labels read correctly against the bars (0 dBFS sits on the
 * "0" mark; post-fader levels above it light the clip light on top).
 * Click to reset the clip lights and peak hold.
 */
import { useEffect, useRef } from 'react';
import { subscribeFrame } from '../../audio/hooks';
import { dbToFaderPos } from '../../audio/mixing';
import type { MeterReading } from '../../audio/types';
import { MeterBallistics, drawBar, fitCanvas, isDisplayed, readMeterColors } from '../levels/meterDraw';
import { FADER_CAP_H } from './Fader';
import styles from './MixerPanel.module.css';

const CLIP_H = 4;
const faderScale = (db: number) => dbToFaderPos(db);

export function StripMeter(props: { read: () => MeterReading; label: string; testId?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const meterRef = useRef(new MeterBallistics());
  const readRef = useRef(props.read);
  readRef.current = props.read;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = readMeterColors(canvas);
    const m = meterRef.current;
    let dirty = true;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => (dirty = true)) : null;
    ro?.observe(canvas);
    const unsub = subscribeFrame((_t, now) => {
      if (!isDisplayed(canvas)) {
        dirty = true; // background tab: no reading or drawing; repaint when shown
        return;
      }
      const changed = m.update(readRef.current(), now);
      if (!changed && !dirty && m.idle) return;
      dirty = false;
      const fit = fitCanvas(canvas);
      if (!fit) return;
      const { ctx, w, h } = fit;
      ctx.clearRect(0, 0, w, h);
      const barW = Math.max(2, Math.floor((w - 1) / 2));
      // Same travel as the fader cap: the scale's +6 dB at the top, −∞ at the bottom.
      const inset = FADER_CAP_H / 2;
      for (let c = 0; c < 2; c++) {
        const x = c * (barW + 1);
        ctx.fillStyle = m.ch[c].clip ? colors.clipOn : colors.clipOff;
        ctx.fillRect(x, 0, barW, CLIP_H);
        drawBar(ctx, { x, y: inset, w: barW, h: Math.max(1, h - 2 * inset), vertical: true }, m.ch[c], colors, faderScale);
      }
    });
    return () => {
      unsub();
      ro?.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className={styles.meter}
      role="meter"
      aria-label={props.label}
      title={`${props.label}. Click to reset the clip lights.`}
      onClick={() => meterRef.current.resetClip()}
      data-testid={props.testId}
    />
  );
}

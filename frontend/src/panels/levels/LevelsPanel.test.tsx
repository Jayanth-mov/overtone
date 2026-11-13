import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FakeEngine } from '../../audio/testing/fakeEngine';
import { MeterBallistics, dbFraction, readMeterColors, readMeterFont, toDb } from './meterDraw';

const { fake } = vi.hoisted(() => ({ fake: { engine: null as FakeEngine | null } }));
vi.mock('../../audio/engine', async () => {
  const m = await import('../../audio/testing/fakeEngine');
  fake.engine = m.createFakeEngine();
  return { engine: fake.engine, createEngine: m.createFakeEngine };
});

import LevelsPanel from './LevelsPanel';

describe('LevelsPanel', () => {
  it('renders the master meter and resets on click', () => {
    render(<LevelsPanel />);
    const meter = screen.getByRole('meter', { name: 'Master output level' });
    expect(meter.tagName).toBe('CANVAS');
    fireEvent.click(meter);
  });

  it('reads the meter only while it is on screen (not as a background dock tab)', async () => {
    await import('../../audio/engine');
    const e = fake.engine!;
    const read = vi.fn(() => e.meter);
    e.getMasterMeter = read;
    render(<LevelsPanel />);
    const canvas = screen.getByRole('meter') as HTMLCanvasElement;
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r));
    };
    // happy-dom does no layout: give the canvas a size, as Chrome would.
    let w = 400;
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: () => w });
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, get: () => 40 });
    await frames(3);
    expect(read).toHaveBeenCalled();
    // The dock hides the panel (its tab goes to the background): no more reads.
    w = 0;
    await frames(1);
    read.mockClear();
    await frames(3);
    expect(read).not.toHaveBeenCalled();
    w = 400;
    await frames(2);
    expect(read).toHaveBeenCalled();
  });
});

describe('meter ballistics', () => {
  it('attacks instantly, releases steadily, holds peaks and latches clips', () => {
    const m = new MeterBallistics();
    expect(m.idle).toBe(true);
    m.update({ peak: [0.5, 1.0], rms: [0.2, 0.3] }, 0);
    expect(m.ch[0].peakDb).toBeCloseTo(toDb(0.5), 9);
    expect(m.ch[1].clip).toBe(true);
    expect(m.ch[0].clip).toBe(false);
    // 100 ms of silence: the bar falls 2.6 dB, the hold line stays.
    m.update({ peak: [0, 0], rms: [0, 0] }, 100);
    expect(m.ch[0].peakDb).toBeCloseTo(toDb(0.5) - 2.6, 6);
    expect(m.ch[0].holdDb).toBeCloseTo(toDb(0.5), 9);
    // After the hold time the line falls too.
    for (let t = 200; t <= 4000; t += 100) m.update({ peak: [0, 0], rms: [0, 0] }, t);
    expect(m.ch[0].holdDb).toBeLessThan(toDb(0.5) - 20);
    expect(m.clipped).toBe(true);
    m.resetClip();
    expect(m.clipped).toBe(false);
  });

  it('takes colours and the label font from the theme tokens, never literals', () => {
    const el = document.createElement('div');
    el.style.setProperty('--ot-meter-green', 'rgb(1, 2, 3)');
    el.style.setProperty('--ot-meter-red', 'rgb(4, 5, 6)');
    el.style.setProperty('--ot-font', 'TestSans');
    el.style.setProperty('--ot-font-size-xs', '11px');
    el.style.color = 'rgb(7, 8, 9)';
    document.body.appendChild(el);
    const c = readMeterColors(el);
    expect(c.green).toBe('rgb(1, 2, 3)');
    expect(c.red).toBe('rgb(4, 5, 6)');
    expect(c.clipOn).toBe('rgb(4, 5, 6)');
    // A missing token falls back to the element's (themed) text colour.
    expect(c.yellow).toBe('rgb(7, 8, 9)');
    for (const v of Object.values(c)) expect(v).not.toMatch(/^#/);
    expect(readMeterFont(el)).toBe('11px TestSans');
    el.remove();
  });

  it('maps dB to the meter scale', () => {
    expect(dbFraction(-57, -57)).toBe(0);
    expect(dbFraction(0, -57)).toBe(1);
    expect(dbFraction(-28.5, -57)).toBeCloseTo(0.5, 12);
    expect(dbFraction(3, -57)).toBe(1);
    expect(dbFraction(-Infinity, -57)).toBe(0);
  });
});

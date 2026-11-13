/**
 * Engine behaviour that does not need Web Audio (happy-dom has none): state
 * rules, clamping, persistence, graceful failure, bound methods, commands.
 * Everything that makes sound is covered in real Chrome by e2e/audio-engine.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine, engine } from './engine';
import { registerTransportCommands, stepSpeed, toggleLoop } from './commands';
import { getCommand, matchesShortcut } from '../shell/commands';
import { useView } from '../state/view';

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* no storage */
  }
});

describe('engine without Web Audio', () => {
  it('starts from the default state and keeps the position while stopped', () => {
    const e = createEngine();
    const s = e.getState();
    expect(s).toMatchObject({ loaded: false, playing: false, speed: 1, transpose: 0, source: 'mix', mixChannel: { gain: 1 } });
    expect(e.getTime()).toBe(0);
    e.seek(12.5);
    expect(e.getTime()).toBe(12.5);
    e.seek(-3);
    expect(e.getTime()).toBe(0);
    expect(e.getMasterMeter()).toEqual({ peak: [0, 0], rms: [0, 0] });
    expect(e.getStemMeter('vocals')).toEqual({ peak: [0, 0], rms: [0, 0] });
    expect(e.isPlaying()).toBe(false);
  });

  it('reports a clear error when the browser has no Web Audio', async () => {
    const e = createEngine();
    await e.load('song', { stems: ['vocals'], duration: 10 });
    expect(e.getState()).toMatchObject({ loaded: false, loading: false, error: expect.stringContaining('Web Audio') });
    await e.play();
    expect(e.getState().playing).toBe(false);
  });

  it('clamps and rounds speed and transpose', () => {
    const e = createEngine();
    e.setSpeed(2);
    expect(e.getState().speed).toBe(1.5);
    e.setSpeed(0.1);
    expect(e.getState().speed).toBe(0.5);
    e.setSpeed(0.77777);
    expect(e.getState().speed).toBe(0.778);
    e.setSpeed(NaN);
    expect(e.getState().speed).toBe(0.778);
    e.setTranspose(13);
    expect(e.getState().transpose).toBe(12);
    e.setTranspose(-2.6);
    expect(e.getState().transpose).toBe(-3);
  });

  it('normalises loops', () => {
    const e = createEngine();
    e.setLoop({ start: 5, end: 2 });
    expect(e.getState().loop).toEqual({ start: 2, end: 5 });
    e.setLoop({ start: 3, end: 3 });
    expect(e.getState().loop).toBeNull();
    e.setLoop({ start: NaN, end: 4 });
    expect(e.getState().loop).toBeNull();
    e.setLoopEnabled(true);
    expect(e.getState().loopEnabled).toBe(true);
  });

  it('sets stem, mix-channel and master gains with clamping', () => {
    const e = createEngine();
    e.setStem('vocals', { gain: 3, solo: true });
    expect(e.getState().stems.vocals).toEqual({ gain: 2, muted: false, solo: true });
    e.setStem('mix', { muted: true, gain: 0.5 });
    expect(e.getState().mixChannel).toEqual({ gain: 0.5, muted: true, solo: false });
    e.setMasterGain(-1);
    expect(e.getState().masterGain).toBe(0);
  });

  it('clamps metronome and guide settings', () => {
    const e = createEngine();
    e.setMetronome({ countInBars: 9.4, volume: 1.5, enabled: true });
    expect(e.getState().metronome).toEqual({ enabled: true, volume: 1, countInBars: 8 });
    e.setGuide({ volume: -1, enabled: true });
    expect(e.getState().guide).toEqual({ enabled: true, volume: 0 });
  });

  it('remembers master volume, metronome and guide settings (per browser)', () => {
    const a = createEngine();
    a.setMasterGain(0.5);
    a.setMetronome({ volume: 0.3, countInBars: 2 });
    a.setGuide({ enabled: true });
    const b = createEngine();
    expect(b.getState().masterGain).toBe(0.5);
    expect(b.getState().metronome).toMatchObject({ volume: 0.3, countInBars: 2 });
    expect(b.getState().guide.enabled).toBe(true);
  });

  it('notifies subscribers only on real changes, and unsubscribes', () => {
    const e = createEngine();
    const fn = vi.fn();
    const off = e.subscribe(fn);
    e.setSpeed(0.8);
    e.setSpeed(0.8);
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    e.setSpeed(0.9);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('works with unbound methods (e.g. useSyncExternalStore(engine.subscribe))', () => {
    const e = createEngine();
    const { setSpeed, getState, subscribe } = e;
    const fn = vi.fn();
    const off = subscribe(fn);
    setSpeed(1.25);
    expect(getState().speed).toBe(1.25);
    expect(fn).toHaveBeenCalled();
    off();
  });

  it('getContext returns null without Web Audio', () => {
    expect(createEngine().getContext()).toBeNull();
    expect(createEngine().getOutputLatency()).toBe(0);
  });
});

describe('transport commands', () => {
  it('are registered with their shortcuts', async () => {
    await Promise.resolve(); // registration is deferred by a microtask
    registerTransportCommands(engine); // idempotent
    const ids = [
      ['transport.playPause', 'Space'],
      ['transport.stop', undefined],
      ['transport.goToStart', 'Home'],
      ['transport.goToEnd', 'End'],
      ['transport.nudgeBack', 'ArrowLeft'],
      ['transport.nudgeForward', 'ArrowRight'],
      ['transport.nudgeBackLarge', 'Shift+ArrowLeft'],
      ['transport.nudgeForwardLarge', 'Shift+ArrowRight'],
      ['transport.toggleLoop', 'L'],
      ['transport.speedUp', ']'],
      ['transport.speedDown', '['],
      ['transport.transposeUp', 'Alt+ArrowUp'],
      ['transport.transposeDown', 'Alt+ArrowDown'],
      ['transport.toggleMetronome', 'K'],
      ['transport.toggleGuide', 'G'],
    ] as const;
    for (const [id, shortcut] of ids) {
      const c = getCommand(id);
      expect(c, id).toBeDefined();
      expect(c!.category).toBe('Transport');
      expect(c!.shortcut).toBe(shortcut);
    }
    const ev = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true });
    expect(matchesShortcut(ev, 'Shift+ArrowLeft')).toBe(true);
    expect(matchesShortcut(ev, 'ArrowLeft')).toBe(false);
  });

  it('speed steps snap to 5 %', () => {
    expect(stepSpeed(1, 1)).toBe(1.05);
    expect(stepSpeed(1, -1)).toBe(0.95);
    expect(stepSpeed(0.73, 1)).toBe(0.8);
    expect(stepSpeed(0.73, -1)).toBe(0.7);
    expect(stepSpeed(1.5, 1)).toBe(1.5);
    expect(stepSpeed(0.5, -1)).toBe(0.5);
  });

  it('metronome / guide / speed / transpose commands drive the engine', async () => {
    await Promise.resolve();
    const before = engine.getState();
    await getCommand('transport.toggleMetronome')!.run();
    expect(engine.getState().metronome.enabled).toBe(!before.metronome.enabled);
    await getCommand('transport.toggleGuide')!.run();
    expect(engine.getState().guide.enabled).toBe(!before.guide.enabled);
    engine.setSpeed(1);
    await getCommand('transport.speedDown')!.run();
    expect(engine.getState().speed).toBe(0.95);
    await getCommand('transport.transposeUp')!.run();
    expect(engine.getState().transpose).toBe(before.transpose + 1);
  });

  it('loop toggling uses the editor selection, and a new selection moves the loop', async () => {
    await Promise.resolve();
    const e = engine;
    e.setLoopEnabled(false);
    useView.getState().setSelection({ start: 4, end: 6.5 });
    toggleLoop(e);
    expect(e.getState().loopEnabled).toBe(true);
    expect(e.getState().loop).toEqual({ start: 4, end: 6.5 });
    useView.getState().setSelection({ start: 10, end: 12 });
    expect(e.getState().loop).toEqual({ start: 10, end: 12 });
    toggleLoop(e);
    expect(e.getState().loopEnabled).toBe(false);
    useView.getState().setSelection({ start: 20, end: 22 });
    expect(e.getState().loop).toEqual({ start: 10, end: 12 });
  });
});

import { describe, expect, it } from 'vitest';
import { SongClock, type ClockSource } from './clock';
import { micShiftSec, midiShiftSec, type LatencyInputs } from './latency';

/**
 * A fake engine: song time advances with the real clock while playing; the
 * AudioContext clock is ctxOffset + real time, quantised to 256-frame
 * callbacks like Chrome's currentTime.
 */
function fakeEngine() {
  const st = { real: 0, song: 10, playing: true, speed: 1, ctxOffset: 3.25 };
  const source: ClockSource = {
    perfNow: () => 5000 + st.real * 1000,
    contextTime: () => Math.floor(((st.ctxOffset + st.real) * 48000) / 256) * (256 / 48000),
    songTime: () => st.song,
    isPlaying: () => st.playing,
    speed: () => st.speed,
  };
  const advance = (sec: number, clock: SongClock, sampleEvery = 1 / 60) => {
    const steps = Math.round(sec / sampleEvery);
    for (let i = 0; i < steps; i++) {
      st.real += sampleEvery;
      if (st.playing) st.song += sampleEvery * st.speed;
      clock.sample();
    }
  };
  return { st, source, advance };
}

describe('SongClock', () => {
  it('reads the song position at a past performance time', () => {
    const e = fakeEngine();
    const clock = new SongClock(e.source);
    e.advance(2, clock);
    // 300 ms ago the song was 0.3 s earlier.
    const r = clock.atPerf(e.source.perfNow() - 300);
    expect(r.playing).toBe(true);
    expect(r.song).toBeCloseTo(e.st.song - 0.3, 3);
  });

  it('reads the song position at a past AudioContext time despite quantised currentTime', () => {
    const e = fakeEngine();
    const clock = new SongClock(e.source);
    e.advance(2, clock);
    const ctxNowExact = e.st.ctxOffset + e.st.real;
    const r = clock.atContext(ctxNowExact - 0.25);
    // currentTime lags by up to one 256-frame callback (5.3 ms); the median fit keeps it within that.
    expect(Math.abs(r.song - (e.st.song - 0.25))).toBeLessThan(0.006);
  });

  it('scales with playback speed', () => {
    const e = fakeEngine();
    e.st.speed = 0.5;
    const clock = new SongClock(e.source);
    e.advance(2, clock);
    expect(clock.atPerf(e.source.perfNow() - 400).song).toBeCloseTo(e.st.song - 0.2, 3);
  });

  it('never interpolates across a seek', () => {
    const e = fakeEngine();
    const clock = new SongClock(e.source);
    e.advance(1, clock);
    const beforeSeekPerf = e.source.perfNow();
    const songBefore = e.st.song;
    e.st.song = 50; // seek
    e.advance(1, clock);
    // A moment just before the seek reads the old stretch…
    expect(clock.atPerf(beforeSeekPerf - 100).song).toBeCloseTo(songBefore - 0.1, 3);
    // …and one after it the new stretch.
    expect(clock.atPerf(e.source.perfNow() - 200).song).toBeCloseTo(e.st.song - 0.2, 3);
  });

  it('holds still while paused and extrapolates forward from the newest anchor', () => {
    const e = fakeEngine();
    const clock = new SongClock(e.source);
    e.advance(1, clock);
    e.st.playing = false;
    e.advance(1, clock);
    const r = clock.atPerf(e.source.perfNow() - 300);
    expect(r.playing).toBe(false);
    expect(r.song).toBeCloseTo(e.st.song, 6);
    e.st.playing = true;
    e.advance(0.5, clock);
    // 50 ms in the future (an event stamped slightly ahead) extrapolates.
    expect(clock.atPerf(e.source.perfNow() + 50).song).toBeCloseTo(e.st.song + 0.05, 3);
  });
});

describe('SongClock after play/resume (the engine lead-in)', () => {
  /**
   * play() at real time 1 s: the engine reports playing at once, but the song
   * position holds for `holdMs` (start lead + output latency) before it moves.
   * Anchors arrive every 9.4 ms (mic blocks and frames interleaved).
   */
  function resumed(speed: number, holdMs: number, untilMs: number) {
    const startMs = 1000 + holdMs;
    const songAt = (ms: number) => (ms < startMs ? 10 : 10 + ((ms - startMs) / 1000) * speed);
    const clock = new SongClock({ perfNow: () => 0, contextTime: () => null, songTime: () => 0, isPlaying: () => true, speed: () => speed });
    for (let ms = 400; ms < 1000; ms += 9.4) clock.push({ perf: ms, ctx: Number.NaN, song: 10, playing: false, speed });
    for (let ms = 1000; ms <= untilMs; ms += 9.4) clock.push({ perf: ms, ctx: Number.NaN, song: songAt(ms), playing: true, speed });
    return { clock, songAt, startMs };
  }

  it('reads live positions right after the sound starts without a late bias', () => {
    for (const [speed, hold] of [
      [1, 70], // direct playback
      [0.7, 230], // through the time-stretcher
    ]) {
      for (const after of [20, 60, 120, 200]) {
        const { clock, songAt, startMs } = resumed(speed, hold, 1000 + hold + after);
        const q = startMs + after;
        // Error in real-time ms: the old fit read up to ~110 ms late here.
        expect(Math.abs((clock.atPerf(q).song - songAt(q)) / speed) * 1000).toBeLessThan(2);
      }
    }
  });

  it('reads the held position during the lead-in, then the moving line backwards over it', () => {
    const { clock, startMs } = resumed(0.7, 230, 1150);
    // Still in the hold: the engine's held position.
    expect(clock.atPerf(1150).song).toBeCloseTo(10, 6);
    // Once moving, a moment inside the hold reads as "before the music started", for timing.
    const later = resumed(0.7, 230, startMs + 300);
    expect(later.clock.atPerf(startMs - 100).song).toBeCloseTo(10 - 0.07, 3);
  });

  it('keeps sub-callback accuracy on the AudioContext axis after a resume', () => {
    const e = fakeEngine();
    const clock = new SongClock(e.source);
    e.st.playing = false;
    e.advance(0.5, clock, 1 / 100);
    // Resume: 'playing' at once, the song holds for 90 ms, then moves.
    e.st.playing = true;
    const songAtResume = e.st.song;
    const realAtResume = e.st.real;
    for (let k = 0; k < 9; k++) {
      e.st.real += 0.01;
      clock.sample();
    }
    e.st.song = songAtResume;
    const moveAt = e.st.real;
    e.advance(0.05, clock, 1 / 100);
    const ctxExact = e.st.ctxOffset + e.st.real;
    const r = clock.atContext(ctxExact - 0.02);
    expect(Math.abs(r.song - (songAtResume + (e.st.real - 0.02 - moveAt)))).toBeLessThan(0.006);
    expect(realAtResume).toBeLessThan(moveAt);
  });
});

describe('latency compensation', () => {
  const base: LatencyInputs = { roundTripMs: null, inputLatencyMs: 12, engineOutputMs: 30, micTrimMs: 0, midiTrimMs: 0 };

  it('shifts mic frames by the input latency when not calibrated', () => {
    expect(micShiftSec(base)).toBeCloseTo(0.012, 9);
    expect(midiShiftSec(base)).toBeCloseTo(0, 9);
  });

  it('uses the measured round trip minus what the engine already compensates', () => {
    const cal = { ...base, roundTripMs: 95 };
    // Mic: RT − L_eng = 65 ms.
    expect(micShiftSec(cal)).toBeCloseTo(0.065, 9);
    // MIDI: true output latency (95 − 12 = 83) minus the engine's 30 ms.
    expect(midiShiftSec(cal)).toBeCloseTo(0.053, 9);
  });

  it('adds the manual trims', () => {
    const t = { ...base, roundTripMs: 95, micTrimMs: 10, midiTrimMs: -5 };
    expect(micShiftSec(t)).toBeCloseTo(0.075, 9);
    expect(midiShiftSec(t)).toBeCloseTo(0.048, 9);
  });
});

/**
 * Click-free gain automation with a mirror of what has been scheduled.
 *
 * Web Audio ramps start from the previous automation event, so a ramp added
 * later can begin in the wrong place. FadeParam keeps its own list of linear
 * ramps, anchors every new ramp with cancelAndHoldAtTime + setValueAtTime at
 * the exact value the parameter will have at that moment, and can therefore
 * truncate or reverse a fade that is in progress without a jump.
 */
interface Ramp {
  t0: number;
  v0: number;
  t1: number;
  v1: number;
}

export class FadeParam {
  private ramps: Ramp[] = [];

  constructor(
    private readonly param: AudioParam,
    private readonly now: () => number,
    private readonly initial = 0,
  ) {
    param.value = initial;
  }

  /** Value the parameter has (or will have) at context time t. */
  valueAt(t: number): number {
    let v = this.initial;
    for (const r of this.ramps) {
      if (t < r.t0) break;
      v = t >= r.t1 || r.t1 <= r.t0 ? r.v1 : r.v0 + ((r.v1 - r.v0) * (t - r.t0)) / (r.t1 - r.t0);
    }
    return v;
  }

  /** Forget everything scheduled from t on (the value at t is held). */
  cancelFrom(t: number): void {
    const at = Math.max(t, this.now());
    const v = this.valueAt(at);
    this.ramps = this.ramps
      .filter((r) => r.t0 < at)
      .map((r) => (r.t1 > at ? { t0: r.t0, v0: r.v0, t1: at, v1: v } : r));
    try {
      this.param.cancelAndHoldAtTime(at);
    } catch {
      this.param.cancelScheduledValues(at);
    }
    this.param.setValueAtTime(v, at);
  }

  /** Ramp linearly from the value at t to `value`, reaching it at t + dur (dur 0 = jump). */
  rampTo(t: number, value: number, dur: number): void {
    const at = Math.max(t, this.now());
    this.cancelFrom(at);
    const v0 = this.valueAt(at);
    this.ramps.push({ t0: at, v0, t1: at + Math.max(0, dur), v1: value });
    if (dur > 0) this.param.linearRampToValueAtTime(value, at + dur);
    else this.param.setValueAtTime(value, at);
  }

  /** Drop mirror entries that ended before t (bookkeeping only). */
  prune(t: number): void {
    if (this.ramps.length < 8) return;
    const keepFrom = this.ramps.findIndex((r) => r.t1 >= t);
    if (keepFrom > 1) this.ramps.splice(0, keepFrom - 1);
  }
}

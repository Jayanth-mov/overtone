/**
 * Steady timer for the lookahead scheduler. Runs in a tiny inline Web Worker
 * because worker timers keep firing at full rate in background tabs (main-thread
 * timers are throttled to 1 Hz there, which would starve the metronome).
 * Falls back to setInterval where workers are unavailable.
 */
export interface Ticker {
  start(): void;
  stop(): void;
  readonly running: boolean;
}

const WORKER_SOURCE = `
let id = null;
onmessage = (e) => {
  const [cmd, ms] = e.data;
  if (cmd === 'start') {
    if (id !== null) clearInterval(id);
    id = setInterval(() => postMessage(0), ms);
  } else if (id !== null) {
    clearInterval(id);
    id = null;
  }
};`;

export function createTicker(intervalMs: number, onTick: () => void): Ticker {
  let running = false;
  let worker: Worker | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = () => {
    if (!running) return;
    try {
      onTick();
    } catch (err) {
      console.error('[audio] scheduler tick failed', err);
    }
  };

  function ensureWorker(): Worker | null {
    if (worker || typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
      return worker;
    }
    try {
      const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = tick;
      worker.onerror = () => {
        // Fall back to a main-thread timer if the worker dies.
        worker?.terminate();
        worker = null;
        if (running && timer === null) timer = setInterval(tick, intervalMs);
      };
    } catch {
      worker = null;
    }
    return worker;
  }

  return {
    get running() {
      return running;
    },
    start() {
      if (running) return;
      running = true;
      const w = ensureWorker();
      if (w) w.postMessage(['start', intervalMs]);
      else timer = setInterval(tick, intervalMs);
    },
    stop() {
      if (!running) return;
      running = false;
      worker?.postMessage(['stop', 0]);
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

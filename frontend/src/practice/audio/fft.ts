/**
 * Minimal radix-2 FFT plus an AnalyserNode-equivalent spectrum, so chroma and
 * calibration code can be exercised offline (unit tests, recorded buffers)
 * exactly as they run on live AnalyserNode data.
 */

/** In-place iterative radix-2 FFT. `re` and `im` must have the same power-of-two length. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  if (n !== im.length || (n & (n - 1)) !== 0) throw new Error('fft: length must be a power of two');
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1;
      let cIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const aRe = re[i + k];
        const aIm = im[i + k];
        const bRe = re[i + k + half] * cRe - im[i + k + half] * cIm;
        const bIm = re[i + k + half] * cIm + im[i + k + half] * cRe;
        re[i + k] = aRe + bRe;
        im[i + k] = aIm + bIm;
        re[i + k + half] = aRe - bRe;
        im[i + k + half] = aIm - bIm;
        const nRe = cRe * wRe - cIm * wIm;
        cIm = cRe * wIm + cIm * wRe;
        cRe = nRe;
      }
    }
  }
}

/** Blackman window (alpha = 0.16), as used by AnalyserNode. */
export function blackman(n: number): Float64Array {
  const w = new Float64Array(n);
  const a0 = 0.42;
  const a1 = 0.5;
  const a2 = 0.08;
  for (let i = 0; i < n; i++) {
    w[i] = a0 - a1 * Math.cos((2 * Math.PI * i) / n) + a2 * Math.cos((4 * Math.PI * i) / n);
  }
  return w;
}

/**
 * The dB spectrum AnalyserNode.getFloatFrequencyData would produce for the last
 * `fftSize` samples of `signal` with smoothingTimeConstant = 0.
 */
export function analyserSpectrumDb(signal: ArrayLike<number>, fftSize: number): Float32Array {
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const w = blackman(fftSize);
  const offset = Math.max(0, signal.length - fftSize);
  for (let i = 0; i < fftSize; i++) {
    const v = i + offset < signal.length ? signal[i + offset] : 0;
    re[i] = v * w[i];
  }
  fft(re, im);
  const out = new Float32Array(fftSize / 2);
  for (let k = 0; k < fftSize / 2; k++) {
    const mag = Math.hypot(re[k], im[k]) / fftSize;
    out[k] = mag > 0 ? 20 * Math.log10(mag) : -Infinity;
  }
  return out;
}

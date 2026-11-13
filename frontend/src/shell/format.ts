/**
 * Display formatting shared by the shell panels and the status bar.
 * Sizes use decimal units like macOS Finder (1 MB = 1,000,000 bytes).
 */

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  const decimals = value >= 100 ? 1 : 2;
  return `${value.toFixed(decimals)} ${SIZE_UNITS[unit]}`;
}

export function formatSampleRate(hz: number | null | undefined): string {
  if (!hz || !Number.isFinite(hz)) return '—';
  return `${Math.round(hz)} Hz`;
}

export function formatChannels(n: number | null | undefined): string {
  if (!n || !Number.isFinite(n)) return '—';
  if (n === 1) return 'Mono';
  if (n === 2) return 'Stereo';
  return `${n} ch`;
}

/** Elapsed wall time: "0.8 s", "12.4 s", "3 m 07 s", "1 h 02 m". */
export function formatElapsed(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const totalSeconds = Math.round(seconds);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} m`;
  return `${m} m ${String(s).padStart(2, '0')} s`;
}

/** Seconds between two ISO timestamps (end defaults to `now`), or null. */
export function secondsBetween(startIso: string | null | undefined, endIso?: string | null, now = Date.now()): number | null {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return null;
  const end = endIso ? Date.parse(endIso) : now;
  if (!Number.isFinite(end)) return null;
  return Math.max(0, (end - start) / 1000);
}

/** "12 Nov 2026, 15:42" in the user's locale. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatPercent(fraction: number | null | undefined, decimals = 0): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—';
  return `${(Math.min(1, Math.max(0, fraction)) * 100).toFixed(decimals)}%`;
}

export function formatBpm(bpm: number | null | undefined): string {
  if (!bpm || !Number.isFinite(bpm)) return '—';
  return `${bpm.toFixed(1)} BPM`;
}

/** File name without extension, for export file names. */
export function slugForFile(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\w\s.-]+/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  return cleaned.slice(0, 80) || 'song';
}

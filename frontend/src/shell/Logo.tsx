/**
 * Overtone's mark: the first four partials of a harmonic series as bars
 * (amplitudes falling off like 1, 1/2, 1/3, 1/4), in the waveform green.
 */
export function OvertoneMark({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" className={className} focusable="false">
      <rect x="0.5" y="0.5" width="15" height="15" rx="3.5" fill="var(--ot-logo-bg)" stroke="var(--ot-logo-border)" />
      <rect x="2.75" y="3" width="2.1" height="10" rx="1.05" fill="var(--ot-wave)" />
      <rect x="5.95" y="6.6" width="2.1" height="6.4" rx="1.05" fill="var(--ot-wave)" opacity="0.88" />
      <rect x="9.15" y="8.6" width="2.1" height="4.4" rx="1.05" fill="var(--ot-wave)" opacity="0.74" />
      <rect x="12.35" y="9.9" width="1.9" height="3.1" rx="0.95" fill="var(--ot-wave)" opacity="0.6" />
    </svg>
  );
}

import { ZoomIn, ZoomOut } from 'lucide-react';
import type { PracticeMode } from '../../practice/targets';
import { PX_PER_SEC_LIMITS, usePractice } from '../../state/practice';

/** Horizontal zoom for a practice lane (px per song second), persisted per mode. */
export function ZoomButtons({ mode }: { mode: PracticeMode }) {
  const pps = usePractice((s) => s.pxPerSec[mode]);
  const setSettings = usePractice((s) => s.setSettings);
  const [min, max] = PX_PER_SEC_LIMITS[mode];
  const set = (v: number) => {
    const cur = usePractice.getState().pxPerSec;
    setSettings({ pxPerSec: { ...cur, [mode]: Math.round(Math.min(max, Math.max(min, v))) } });
  };
  return (
    <div className="otp-zoom">
      <button type="button" className="otp-btn otp-btn--icon otp-btn--small" title="Zoom out" disabled={pps <= min} onClick={() => set(pps / 1.25)}>
        <ZoomOut size={12} />
      </button>
      <button type="button" className="otp-btn otp-btn--icon otp-btn--small" title="Zoom in" disabled={pps >= max} onClick={() => set(pps * 1.25)}>
        <ZoomIn size={12} />
      </button>
    </div>
  );
}

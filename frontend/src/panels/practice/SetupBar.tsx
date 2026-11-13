/**
 * Setup strip: microphone picker + live input level, headphones reminder,
 * latency calibration with a manual trim, and the MIDI input picker.
 */
import clsx from 'clsx';
import { Headphones, Keyboard, LoaderCircle, Mic, MicOff, Speaker, Timer, TriangleAlert, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import { engine } from '../../audio/engine';
import { effectiveRoundTripMs } from '../../practice/latency';
import { practice } from '../../practice/session';
import type { PracticeMode } from '../../practice/targets';
import { usePractice } from '../../state/practice';
import { Sep, Slider } from './controls';
import { readPalette } from './canvas';

export function SetupBar({ mode }: { mode: PracticeMode | null }) {
  return (
    <div className="otp-bar otp-bar--setup" data-testid="practice-setup">
      {mode === 'piano' ? <MidiPicker /> : <MicPicker />}
      <Sep />
      {mode === 'piano' ? null : (
        // Speaker bleed only disturbs what the microphone hears; a MIDI keyboard does not care.
        <>
          <HeadphonesBadge />
          <Sep />
        </>
      )}
      <LatencyControls mode={mode} />
      {mode === 'piano' ? (
        // Optional in piano mode (only for calibration, which opens the mic itself).
        <span className="otp-group otp-hide-narrow">
          <Sep />
          <MicPicker compact />
        </span>
      ) : null}
    </div>
  );
}

function MicPicker({ compact = false }: { compact?: boolean }) {
  const mic = usePractice((s) => s.mic);
  const deviceId = usePractice((s) => s.micDeviceId);
  const open = mic.status === 'open';
  const busy = mic.status === 'opening';
  const labelled = mic.devices.filter((d) => d.label);

  return (
    <div className="otp-group" title={compact ? 'Microphone (used for latency calibration)' : 'Microphone'}>
      {mic.status === 'error' ? <MicOff size={14} className="otp-error" /> : <Mic size={14} className="otp-dim" />}
      {open && labelled.length > 0 ? (
        <select
          className="otp-select"
          aria-label="Microphone"
          data-testid="practice-mic-select"
          value={deviceId ?? mic.devices.find((d) => d.label === mic.label)?.deviceId ?? 'default'}
          onChange={(e) => void practice.selectMic(e.currentTarget.value === 'default' ? null : e.currentTarget.value)}
          style={compact ? { maxWidth: 150 } : undefined}
        >
          {!mic.devices.some((d) => d.deviceId === 'default') && <option value="default">System default</option>}
          {labelled.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.deviceId === 'default' ? `System default (${d.label.replace(/^Default\s*-\s*/i, '')})` : d.label}
            </option>
          ))}
        </select>
      ) : (
        <button
          type="button"
          className="otp-btn otp-btn--small"
          disabled={busy}
          data-testid="practice-mic-enable"
          onClick={() => void practice.enableMic()}
          title={mic.error ?? 'Allow microphone access to sing or play guitar'}
        >
          {busy ? <LoaderCircle size={12} className="otp-spin" /> : null}
          {busy ? 'Opening…' : mic.status === 'error' ? 'Retry microphone' : 'Enable microphone'}
        </button>
      )}
      {!compact && <LevelMeter active={open} />}
      {mic.status === 'error' && mic.error ? (
        <span className="otp-label otp-error" title={mic.error} style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {mic.error}
        </span>
      ) : null}
      {open && mic.suspended ? (
        <button type="button" className="otp-badge otp-badge--warn" onClick={() => void practice.enableMic()}>
          Audio paused: click to start
        </button>
      ) : null}
    </div>
  );
}

/** Horizontal peak/RMS meter with peak hold, drawn on a canvas each frame. */
function LevelMeter({ active }: { active: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    let g: CanvasRenderingContext2D | null = null;
    try {
      g = canvas?.getContext('2d') ?? null;
    } catch {
      g = null;
    }
    if (!canvas || !g) return;
    const ctx = g;
    const pal = readPalette(canvas);
    const dpr = window.devicePixelRatio || 1;
    let lastText = '';
    return subscribeFrame(() => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const lvl = practice.mic.readLevel();
      const pos = (db: number) => Math.max(0, Math.min(1, (db + 60) / 60)) * w;
      // Coloured zones dimmed, lit up to the RMS level.
      const zones: [number, number, string][] = [
        [-60, -18, pal['meter-green']],
        [-18, -6, pal['meter-yellow']],
        [-6, 0, pal['meter-red']],
      ];
      for (const [a, b, col] of zones) {
        ctx.globalAlpha = 0.18;
        ctx.fillStyle = col;
        ctx.fillRect(pos(a), 1, pos(b) - pos(a), h - 2);
        ctx.globalAlpha = 1;
        const lit = Math.min(pos(b), pos(lvl.rmsDb));
        if (lit > pos(a)) ctx.fillRect(pos(a), 1, lit - pos(a), h - 2);
      }
      if (Number.isFinite(lvl.peakDb) && lvl.peakDb > -60) {
        ctx.fillStyle = lvl.clip ? pal['meter-red'] : pal['meter-peak'];
        ctx.fillRect(Math.min(w - 2, pos(lvl.peakDb)), 0, 2, h);
      }
      const text = !active ? '—' : Number.isFinite(lvl.peakDb) && lvl.peakDb > -90 ? `${lvl.peakDb.toFixed(0)} dB` : '−∞ dB';
      if (text !== lastText && textRef.current) {
        textRef.current.textContent = text;
        textRef.current.dataset.db = Number.isFinite(lvl.peakDb) ? lvl.peakDb.toFixed(1) : '-Infinity';
        lastText = text;
      }
    });
  }, [active]);
  return (
    <>
      <div className="otp-meter" title="Input level (peak, with hold). Aim for −18 to −6 dB when singing or strumming.">
        <canvas ref={canvasRef} />
      </div>
      <span ref={textRef} className="otp-meter-db" data-testid="practice-mic-level">
        —
      </span>
    </>
  );
}

function HeadphonesBadge() {
  const ack = usePractice((s) => s.headphonesAck);
  const output = usePractice((s) => s.output);
  const setSettings = usePractice((s) => s.setSettings);
  if (ack || output.headphones === true) {
    return (
      <button
        type="button"
        className="otp-badge otp-badge--ok"
        title={
          ack
            ? 'You confirmed you are using headphones. Click to show the reminder again.'
            : `Output: ${output.label ?? 'headphones'}`
        }
        onClick={() => ack && setSettings({ headphonesAck: false })}
      >
        <Headphones size={13} />
        Headphones
      </button>
    );
  }
  const speakers = output.headphones === false;
  return (
    <button
      type="button"
      className="otp-badge otp-badge--warn"
      data-testid="practice-headphones"
      title={`${
        speakers ? `Output: ${output.label}. ` : ''
      }Use headphones: the backing track coming out of speakers reaches the microphone and confuses the scoring. Click once you have them on.`}
      onClick={() => setSettings({ headphonesAck: true })}
    >
      {speakers ? <Speaker size={13} /> : <Headphones size={13} />}
      {speakers ? 'Speakers: use headphones' : 'Use headphones'}
    </button>
  );
}

function LatencyControls({ mode }: { mode: PracticeMode | null }) {
  const calibration = usePractice((s) => s.calibration);
  const micTrim = usePractice((s) => s.micTrimMs);
  const midiTrim = usePractice((s) => s.midiTrimMs);
  const setSettings = usePractice((s) => s.setSettings);
  // The engine's output latency is known once its context runs with a song loaded.
  useEngineState((s) => `${s.songId}|${s.loaded}|${s.playing}`);
  const isMidi = mode === 'piano';
  const trim = isMidi ? midiTrim : micTrim;
  const record = calibration.record;
  const lat = practice.latency();
  const rt = effectiveRoundTripMs(lat);
  const running = calibration.status === 'running';
  const stale =
    record && Math.abs(record.engineOutputMs - engine.getOutputLatency() * 1000) > 10
      ? 'The output device seems to have changed since this was measured. Recalibrate.'
      : null;

  return (
    <div className="otp-group">
      <Timer size={14} className="otp-dim" />
      <span
        className="otp-label"
        data-testid="practice-latency"
        title={
          record
            ? `Round trip measured ${new Date(record.measuredAt).toLocaleString()} (±${record.spreadMs} ms)` +
              `${record.label ? ` with ${record.label}` : ''}. Output latency reported by the browser: ${Math.round(lat.engineOutputMs)} ms.`
            : 'Estimated from the browser’s reported latencies. Calibrate for accurate timing.'
        }
      >
        <span className="otp-hide-narrow">Latency </span>
        <span className={clsx('otp-value', stale && 'otp-warn')}>
          {record ? '' : '≈ '}
          {Math.round(rt)} ms
        </span>
        {record ? '' : ' (est.)'}
      </span>
      {running ? (
        <>
          <span className="otp-label">
            <LoaderCircle size={12} className="otp-spin" style={{ verticalAlign: -2 }} /> Listening…{' '}
            {Math.round(calibration.progress * 100)}%
          </span>
          <button type="button" className="otp-btn otp-btn--small" onClick={() => practice.cancelCalibration()}>
            Cancel
          </button>
        </>
      ) : (
        <button
          type="button"
          className="otp-btn otp-btn--small"
          data-testid="practice-calibrate"
          title={
            'Plays a few clicks and listens for them on the microphone to measure the round-trip latency. ' +
            'Turn the volume up; with headphones, hold an earcup next to the microphone.'
          }
          onClick={() => void practice.calibrate()}
        >
          {record ? 'Recalibrate' : 'Calibrate'}
        </button>
      )}
      {calibration.status === 'failed' && calibration.message ? (
        <span className="otp-warn" title={calibration.message} style={{ display: 'inline-flex' }}>
          <TriangleAlert size={13} />
        </span>
      ) : null}
      {stale ? (
        <span className="otp-warn" title={stale} style={{ display: 'inline-flex' }}>
          <TriangleAlert size={13} />
        </span>
      ) : null}
      {record && !running ? (
        <button
          type="button"
          className="otp-btn otp-btn--icon otp-btn--small"
          title="Forget the measured latency"
          onClick={() => practice.clearCalibration()}
          style={{ width: 18 }}
        >
          <X size={11} />
        </button>
      ) : null}
      <span className="otp-label otp-hide-narrow" style={{ marginLeft: 4 }}>
        Trim
      </span>
      <Slider
        value={trim}
        min={-150}
        max={150}
        resetTo={0}
        label={isMidi ? 'MIDI timing trim (ms)' : 'Microphone timing trim (ms)'}
        title={`${isMidi ? 'MIDI' : 'Microphone'} timing trim. Raise it if you are judged late when you are on time; lower it if judged early. Double-click to reset.`}
        testId="practice-trim"
        onChange={(v) => setSettings(isMidi ? { midiTrimMs: v } : { micTrimMs: v })}
      />
      <span className="otp-value" style={{ width: 52, fontSize: 'var(--ot-font-size-sm)' }}>
        {trim > 0 ? '+' : trim < 0 ? '−' : ''}
        {Math.abs(trim)} ms
      </span>
    </div>
  );
}

function MidiPicker() {
  const midi = usePractice((s) => s.midi);
  const inputId = usePractice((s) => s.midiInputId);
  const setSettings = usePractice((s) => s.setSettings);
  const ledRef = useRef<HTMLSpanElement>(null);
  useEffect(
    () =>
      subscribeFrame(() => {
        const on = practice.pressed.size > 0;
        if (ledRef.current && ledRef.current.classList.contains('is-on') !== on) ledRef.current.classList.toggle('is-on', on);
      }),
    [],
  );

  let body;
  if (midi.support === 'unsupported') {
    body = (
      <span className="otp-label otp-error" data-testid="practice-midi-status">
        No Web MIDI in this browser (use Chrome or Edge)
      </span>
    );
  } else if (midi.support === 'denied' || midi.support === 'error') {
    body = (
      <span className="otp-label otp-error" data-testid="practice-midi-status" title={midi.error ?? undefined}>
        {midi.support === 'denied' ? 'MIDI access blocked (see site settings)' : 'MIDI is unavailable'}
      </span>
    );
  } else if (midi.support !== 'granted') {
    body = (
      <button type="button" className="otp-btn otp-btn--small" onClick={() => void practice.midi.request()}>
        {midi.support === 'pending' ? 'Connecting…' : 'Connect MIDI'}
      </button>
    );
  } else if (midi.devices.length === 0) {
    body = (
      <span className="otp-label otp-warn" data-testid="practice-midi-status">
        No MIDI keyboard found. Plug one in.
      </span>
    );
  } else {
    // A remembered keyboard that is not plugged in today: every input is used (see MidiInput.listensToAll).
    const known = midi.devices.some((d) => d.id === inputId);
    body = (
      <select
        className="otp-select"
        aria-label="MIDI input"
        data-testid="practice-midi-select"
        value={known ? inputId : 'all'}
        onChange={(e) => setSettings({ midiInputId: e.currentTarget.value })}
      >
        <option value="all">All MIDI inputs</option>
        {midi.devices.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
            {d.connected ? '' : d.id === inputId ? ' (disconnected: using all inputs)' : ' (disconnected)'}
          </option>
        ))}
      </select>
    );
  }
  return (
    <div className="otp-group" title="MIDI keyboard">
      <Keyboard size={14} className="otp-dim" />
      {body}
      <span ref={ledRef} className="otp-led" title="Key activity" />
      {midi.lastNote ? <span className="otp-label otp-mono">{midi.lastNote}</span> : null}
    </div>
  );
}

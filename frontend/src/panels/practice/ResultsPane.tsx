/**
 * Results of the last take: overall and per-section accuracy, the timing
 * histogram (early ← → late), best scores for this song and mode, and
 * "practice this section" loops.
 */
import clsx from 'clsx';
import { Repeat, Trophy, X } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { useEngineState } from '../../audio/hooks';
import { formatTime } from '../../score/timemap';
import { formatMs } from '../../practice/music';
import { formatPercent, type PracticeResults, type TimingStats } from '../../practice/scoring/results';
import { practice } from '../../practice/session';
import type { PracticeMode } from '../../practice/targets';
import { usePractice } from '../../state/practice';

const TIMING_TITLE: Record<PracticeMode, string> = {
  piano: 'Timing (key presses)',
  sing: 'Timing (entry on each note’s pitch)',
  guitar: 'Timing (chord change heard)',
};

export function ResultsPane({ mode }: { mode: PracticeMode }) {
  useSyncExternalStore(practice.subscribe, practice.getVersion);
  const results = usePractice((s) => s.results);
  const best = usePractice((s) => s.best);
  const newBest = usePractice((s) => s.newBest);
  const phase = usePractice((s) => s.phase);
  const live = usePractice((s) => s.live);
  const setSettings = usePractice((s) => s.setSettings);
  const loopKey = useEngineState((s) => (s.loopEnabled && s.loop ? `${s.loop.start.toFixed(3)}-${s.loop.end.toFixed(3)}` : ''));
  const songId = practice.score?.song_id;
  const r = results && results.songId === songId && results.mode === mode ? results : null;
  const looped = loopKey ? practice.loopedSection() : -1;
  const sections = practice.sections;

  return (
    <aside className="otp-results" data-testid="practice-results">
      <div className="otp-results-head">
        <span>Results</span>
        <span className="otp-label">{phase === 'idle' ? (r ? r.settingsLabel : '') : 'take in progress'}</span>
        <span className="otp-spacer" />
        <button type="button" className="otp-btn otp-btn--icon otp-btn--small" title="Hide results" onClick={() => setSettings({ resultsOpen: false })}>
          <X size={12} />
        </button>
      </div>
      <div className="otp-results-body">
        {phase !== 'idle' ? (
          <div>
            <div className="otp-section-title">This take so far</div>
            <div className="otp-score">
              <div className="otp-score-big" data-testid="practice-live-accuracy">
                {formatPercent(live.accuracy)}
              </div>
              <div className="otp-score-meta">
                <span>{live.detail || 'Nothing judged yet'}</span>
                <span>Streak {live.streak} · best streak {live.bestStreak}</span>
              </div>
            </div>
          </div>
        ) : r ? (
          <TakeSummary r={r} newBest={newBest} />
        ) : (
          <div className="otp-label">No take yet. Press Practice and play along; results appear here when you stop.</div>
        )}

        {best?.overall ? (
          <div className="otp-label otp-best" data-testid="practice-best">
            <Trophy size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
            Best for this song: <span className="otp-value">{formatPercent(best.overall.accuracy)}</span> · {best.overall.settings} ·{' '}
            {new Date(best.overall.at).toLocaleDateString()}
          </div>
        ) : null}

        {r && phase === 'idle' ? <TimingBlock timing={r.timing} mode={mode} /> : null}

        {r && phase === 'idle' && r.suggestedTrimMs ? (
          <div className="otp-suggest">
            <span>
              Your key presses were consistently {Math.abs(r.suggestedTrimMs)} ms {r.suggestedTrimMs > 0 ? 'late' : 'early'}. That is
              usually latency, not your playing.
            </span>
            <button type="button" className="otp-btn otp-btn--small otp-btn--accent" onClick={() => practice.applySuggestedTrim()}>
              Shift MIDI timing by {formatMs(-r.suggestedTrimMs)}
            </button>
          </div>
        ) : null}

        <div>
          <div className="otp-section-title">Sections</div>
          <table className="otp-sections" data-testid="practice-sections">
            <thead>
              <tr>
                <th>Section</th>
                <th />
                <th>Take</th>
                <th>Best</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sections.map((s, idx) => {
                const sr = r?.sections[idx];
                const sb = best?.sections[String(s.index)];
                const acc = sr?.accuracy ?? null;
                return (
                  <tr key={idx} className={clsx(looped === idx && 'is-looped')}>
                    <td title={`${formatTime(s.start, 1)}–${formatTime(s.end, 1)}`}>{s.label}</td>
                    <td className="otp-bar-cell">
                      <div className="otp-acc-bar" title={acc === null ? 'Not played' : `${formatPercent(acc)} (${sr?.hits}/${(sr?.judged ?? 0) + (sr?.errors ?? 0)})`}>
                        {acc !== null ? (
                          <span className={clsx(acc < 0.5 ? 'is-low' : acc < 0.8 && 'is-mid')} style={{ width: `${Math.round(acc * 100)}%` }} />
                        ) : null}
                      </div>
                    </td>
                    <td className="otp-num">{formatPercent(acc)}</td>
                    <td className="otp-num" title="Best for this section">
                      {sb ? formatPercent(sb.accuracy) : ''}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="otp-btn otp-btn--small"
                        aria-pressed={looped === idx}
                        title={`Loop ${s.label} and practice it`}
                        data-testid={`practice-loop-${idx}`}
                        onClick={() => void (looped === idx ? practice.practiceSection(null) : practice.practiceSection(idx))}
                      >
                        <Repeat size={11} />
                        {looped === idx ? 'Looping' : 'Practice'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </aside>
  );
}

function TakeSummary({ r, newBest }: { r: PracticeResults; newBest: boolean }) {
  const minutes = Math.floor(r.durationSec / 60);
  const seconds = Math.round(r.durationSec % 60);
  return (
    <div>
      <div className="otp-section-title">Last take</div>
      <div className="otp-score">
        <div className="otp-score-big" data-testid="practice-result-accuracy">
          {formatPercent(r.accuracy)}
        </div>
        <div className="otp-score-meta">
          {newBest ? (
            <span className="otp-newbest">
              <Trophy size={12} /> New best
            </span>
          ) : null}
          <span>
            {r.hits} of {r.judged + r.errors} {r.mode === 'guitar' ? 'chords' : 'notes'}
            {r.meanAbsCents !== null ? ` · ±${Math.round(r.meanAbsCents)}¢ avg` : ''}
          </span>
          <span>
            {minutes}:{String(seconds).padStart(2, '0')} practiced · {Math.round(r.coverage * 100)}% of the song
          </span>
        </div>
      </div>
      <div className="otp-counts" style={{ marginTop: 8 }}>
        {r.counts.map((c) => (
          <div key={c.label} className={clsx('otp-count', `is-${c.tone}`)}>
            <span className="otp-count-value">{c.value}</span>
            <span className="otp-count-label">{c.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TimingBlock({ timing, mode }: { timing: TimingStats; mode: PracticeMode }) {
  const W = 280;
  const H = 92;
  const padB = 14;
  const max = Math.max(1, ...timing.bins);
  const span = timing.maxMs - timing.minMs;
  const xOf = (ms: number) => ((ms - timing.minMs) / span) * W;
  const bw = W / timing.bins.length;
  return (
    <div>
      <div className="otp-section-title">{TIMING_TITLE[mode]}</div>
      {timing.n === 0 ? (
        <div className="otp-label">No timing data in this take.</div>
      ) : (
        <>
          <svg className="otp-hist" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" data-testid="practice-histogram">
            <rect
              x={xOf(-timing.onTimeMs)}
              y={0}
              width={xOf(timing.onTimeMs) - xOf(-timing.onTimeMs)}
              height={H - padB}
              style={{ fill: 'var(--ot-accent-bg)' }}
            />
            {timing.bins.map((c, i) => {
              const h = (c / max) * (H - padB - 6);
              const centre = timing.minMs + (i + 0.5) * timing.binMs;
              const tone = Math.abs(centre) <= timing.onTimeMs ? 'var(--ot-note-hit)' : centre < 0 ? 'var(--ot-stem-piano)' : 'var(--ot-warn)';
              return <rect key={i} x={i * bw + 0.5} y={H - padB - h} width={Math.max(1, bw - 1)} height={h} style={{ fill: tone }} />;
            })}
            <line x1={xOf(0)} x2={xOf(0)} y1={0} y2={H - padB} style={{ stroke: 'var(--ot-text-dim)' }} strokeDasharray="2 2" />
            {timing.medianMs !== null ? (
              <line
                x1={xOf(Math.max(timing.minMs, Math.min(timing.maxMs, timing.medianMs)))}
                x2={xOf(Math.max(timing.minMs, Math.min(timing.maxMs, timing.medianMs)))}
                y1={0}
                y2={H - padB}
                style={{ stroke: 'var(--ot-text-strong)' }}
              />
            ) : null}
            <text x={2} y={H - 3} fontSize={9} style={{ fill: 'var(--ot-text-dim)' }}>
              {timing.minMs} ms
            </text>
            <text x={xOf(0)} y={H - 3} fontSize={9} textAnchor="middle" style={{ fill: 'var(--ot-text-dim)' }}>
              0
            </text>
            <text x={W - 2} y={H - 3} fontSize={9} textAnchor="end" style={{ fill: 'var(--ot-text-dim)' }}>
              +{timing.maxMs} ms
            </text>
          </svg>
          <div className="otp-hist-caption">
            <span>
              ← early {timing.early}
            </span>
            <span className="otp-value">
              median {formatMs(timing.medianMs ?? 0)}
              {timing.sdMs !== null ? ` · ±${Math.round(timing.sdMs)} ms` : ''}
            </span>
            <span>late {timing.late} →</span>
          </div>
        </>
      )}
    </div>
  );
}

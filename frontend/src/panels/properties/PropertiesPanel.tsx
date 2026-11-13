/**
 * Properties of the open song: editable title/artist, file and audio facts,
 * the analysis (tempo, meter, key, …) with one-click quick fixes (spec §1.2:
 * ½×/2× tempo, shift the downbeat, beats per bar, key override), per-song
 * analysis options, the models used and the score's warnings.
 *
 * Quick fixes PATCH the song's overrides; the score is then rebuilt.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight, Info, LoaderCircle, RotateCcw, TriangleAlert } from 'lucide-react';
import '../../shell/panels.css';
import { formatTime } from '../../score/timemap';
import { DEFAULT_OVERRIDES, type Mode, type Quality, type Score, type ScoreOverrides, type Song } from '../../score/types';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { useUi } from '../../state/ui';
import { formatBpm, formatBytes, formatChannels, formatDateTime, formatSampleRate } from '../../shell/format';
import { errorMessage, notify } from '../../shell/notify';
import { LANGUAGES } from '../../shell/languages';
import { rerunStage } from '../../shell/songActions';
import { STAGE_INFO, isBusy } from '../../shell/songStatus';
import { EmptyState, Section, Select } from '../../shell/ui';
import {
  BEATS_PER_BAR,
  MAJOR_TONICS,
  MINOR_TONICS,
  QUICK_FIX_DEFAULTS,
  editsSummary,
  isListedKey,
  keyLabel,
  nextTempoMultiplier,
  quickFixesChanged,
  shiftDownbeat,
} from './quickfix';

const STEM_ORDER = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];

function InlineText({
  value,
  placeholder,
  label,
  onCommit,
  inputRef,
}: {
  value: string;
  placeholder?: string;
  label: string;
  onCommit(next: string): Promise<void>;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  /** Set by Escape: the blur that follows must not save anything. */
  const cancelled = useRef(false);
  useEffect(() => setDraft(value), [value]);
  const commit = async () => {
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(value);
      return;
    }
    const next = draft.trim();
    if (next === value.trim()) {
      setDraft(value);
      return;
    }
    setSaving(true);
    try {
      await onCommit(next);
    } catch (err) {
      setDraft(value);
      notify({ kind: 'error', title: `Couldn't save ${label.toLowerCase()}`, message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur();
    if (e.key === 'Escape') {
      // Cancel: restore the saved value and leave the field at once, so nothing
      // typed after Escape can end up saved.
      e.preventDefault();
      cancelled.current = true;
      setDraft(value);
      e.currentTarget.blur();
    }
  };
  return (
    <input
      ref={inputRef}
      className="ot-inline-input"
      aria-label={label}
      value={draft}
      placeholder={placeholder}
      disabled={saving}
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={onKeyDown}
    />
  );
}

function Confidence({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  return (
    <span className={clsx('ot-confidence', { 'is-low': value < 0.6 })} title="Model confidence">
      {pct}%
    </span>
  );
}

function QuickFixes({ song, score }: { song: Song; score: Score | null }) {
  const [pending, setPending] = useState<string | null>(null);
  const o = song.overrides ?? DEFAULT_OVERRIDES;
  const rebuilding = song.stages.score.status === 'running';
  const disabled = !score || pending !== null;

  const apply = async (what: string, patch: Partial<ScoreOverrides>) => {
    setPending(what);
    try {
      await useLibrary.getState().setOverrides(song.id, patch);
    } catch (err) {
      notify({ kind: 'error', title: "Couldn't apply the fix", message: errorMessage(err) });
    } finally {
      setPending(null);
    }
  };

  const numerator = o.beats_per_bar ?? score?.time_signature.numerator ?? 4;
  const half = nextTempoMultiplier(o.tempo_multiplier, 0.5);
  const double = nextTempoMultiplier(o.tempo_multiplier, 2);
  const keyValue = o.key ? `${o.key.tonic}:${o.key.mode}` : '';
  const edits = editsSummary(o);

  return (
    <>
      <dl className="ot-kv">
        <dt>Tempo</dt>
        <dd>
          <div className="ot-fix-row">
            <span className="ot-fix-value ot-value">{score ? formatBpm(score.tempo_bpm) : '—'}</span>
            <button
              type="button"
              className="ot-btn is-small"
              title="The detected tempo is twice too fast: halve it"
              disabled={disabled || half === null}
              onClick={() => half !== null && void apply('tempo', { tempo_multiplier: half })}
            >
              ½×
            </button>
            <button
              type="button"
              className="ot-btn is-small"
              title="The detected tempo is half of the real one: double it"
              disabled={disabled || double === null}
              onClick={() => double !== null && void apply('tempo', { tempo_multiplier: double })}
            >
              2×
            </button>
            {o.tempo_multiplier !== 1 && <span className="ot-badge is-info">×{o.tempo_multiplier}</span>}
          </div>
        </dd>
        <dt>Meter</dt>
        <dd>
          <div className="ot-fix-row">
            <span className="ot-fix-value ot-value">
              {score ? `${score.time_signature.numerator}/${score.time_signature.denominator}` : '—'}
            </span>
            <Select
              aria-label="Beats per bar"
              title="Force the number of beats per bar"
              disabled={disabled}
              value={o.beats_per_bar ?? ''}
              onChange={(e) =>
                void apply('meter', {
                  beats_per_bar: e.target.value ? Number(e.target.value) : null,
                  downbeat_shift: 0,
                })
              }
            >
              <option value="">Detected</option>
              {BEATS_PER_BAR.map((n) => (
                <option key={n} value={n}>
                  {n} beats
                </option>
              ))}
            </Select>
          </div>
        </dd>
        <dt>Downbeat</dt>
        <dd>
          <div className="ot-fix-row">
            <span className="ot-fix-value" title="Which detected beat counts as beat 1">
              {o.downbeat_shift === 0 ? 'As detected' : `Shifted ${o.downbeat_shift} beat${o.downbeat_shift === 1 ? '' : 's'}`}
            </span>
            <button
              type="button"
              className="ot-icon-btn"
              title="Shift the downbeat one beat earlier"
              aria-label="Shift downbeat earlier"
              disabled={disabled}
              onClick={() => void apply('downbeat', { downbeat_shift: shiftDownbeat(o.downbeat_shift, -1, numerator) })}
            >
              <ChevronLeft size={12} />
            </button>
            <button
              type="button"
              className="ot-icon-btn"
              title="Shift the downbeat one beat later"
              aria-label="Shift downbeat later"
              disabled={disabled}
              onClick={() => void apply('downbeat', { downbeat_shift: shiftDownbeat(o.downbeat_shift, 1, numerator) })}
            >
              <ChevronRight size={12} />
            </button>
          </div>
        </dd>
        <dt>Key</dt>
        <dd>
          <div className="ot-fix-row">
            <span className="ot-fix-value ot-value">{score ? keyLabel(score.key.tonic, score.key.mode) : '—'}</span>
            {score && !o.key && <Confidence value={score.key.confidence} />}
            <Select
              aria-label="Key override"
              title="Override the detected key"
              disabled={disabled}
              value={keyValue}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) void apply('key', { key: null });
                else {
                  const [tonic, mode] = v.split(':');
                  void apply('key', { key: { tonic, mode: mode as Mode } });
                }
              }}
            >
              <option value="">Detected</option>
              {o.key && !isListedKey(o.key.tonic, o.key.mode) && (
                // An override spelled differently from the lists (e.g. "Gb" major) still shows as selected.
                <option value={keyValue}>{keyLabel(o.key.tonic, o.key.mode)}</option>
              )}
              <optgroup label="Major">
                {MAJOR_TONICS.map((t) => (
                  <option key={`${t}:major`} value={`${t}:major`}>
                    {keyLabel(t, 'major')}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Minor">
                {MINOR_TONICS.map((t) => (
                  <option key={`${t}:minor`} value={`${t}:minor`}>
                    {keyLabel(t, 'minor')}
                  </option>
                ))}
              </optgroup>
            </Select>
          </div>
        </dd>
        <dt>Grid</dt>
        <dd className="ot-dim">
          {score
            ? `${score.bars.length} bars · ${score.sections.length} sections · ${score.chords.length} chords · ${score.melody.length} notes`
            : '—'}
        </dd>
      </dl>
      {(pending || rebuilding || quickFixesChanged(o)) && (
        <div className="ot-props-note" data-testid="quickfix-note">
          {pending || rebuilding ? (
            <>
              <LoaderCircle size={12} className="ot-spin" /> Rebuilding the lead sheet…
            </>
          ) : (
            <>
              <Info size={12} /> Quick fixes are applied.
              <button
                type="button"
                className="ot-btn is-small"
                title="Undo the tempo, downbeat, meter and key fixes (chord and lyric edits stay)"
                disabled={disabled}
                onClick={() => void apply('reset', { ...QUICK_FIX_DEFAULTS })}
              >
                <RotateCcw size={11} /> Reset
              </button>
            </>
          )}
        </div>
      )}
      {edits && (
        <div className="ot-props-note" title="Made in the Sheet or Chords & Lyrics panels">
          <Info size={12} /> {edits} applied.
        </div>
      )}
      {!score && (
        <div className="ot-props-note">
          <Info size={12} /> Quick fixes become available once beats and chords are analysed.
        </div>
      )}
    </>
  );
}

function SongOptions({ song }: { song: Song }) {
  const busy = isBusy(song);
  const save = async (options: Song['options']) => {
    try {
      await useLibrary.getState().patch(song.id, { options });
    } catch (err) {
      notify({ kind: 'error', title: "Couldn't change the analysis options", message: errorMessage(err) });
    }
  };
  return (
    <dl className="ot-kv">
      <dt>Separation</dt>
      <dd>
        <div className="ot-fix-row">
          <Select
            aria-label="Separation quality"
            value={song.options.quality}
            onChange={(e) => void save({ ...song.options, quality: e.target.value as Quality })}
          >
            <option value="best">Best (6 stems)</option>
            <option value="fast">Fast (4 stems)</option>
          </Select>
          <button
            type="button"
            className="ot-btn is-small"
            title="Run stem separation again with this setting"
            disabled={busy}
            onClick={() => void rerunStage(song, 'separate')}
          >
            Re-run
          </button>
        </div>
      </dd>
      <dt>Lyrics language</dt>
      <dd>
        <div className="ot-fix-row">
          <Select
            aria-label="Lyrics language"
            value={song.options.language ?? ''}
            onChange={(e) => void save({ ...song.options, language: e.target.value || null })}
          >
            {LANGUAGES.map(([code, name]) => (
              <option key={code ?? 'auto'} value={code ?? ''}>
                {name}
              </option>
            ))}
          </Select>
          <button
            type="button"
            className="ot-btn is-small"
            title={`Run ${STAGE_INFO.lyrics.label} again with this language`}
            disabled={busy}
            onClick={() => void rerunStage(song, 'lyrics')}
          >
            Re-run
          </button>
        </div>
      </dd>
    </dl>
  );
}

/** A "Rename Song…" request older than this is ignored (e.g. by a panel opened much later). */
const RENAME_REQUEST_TTL_MS = 5000;

export default function PropertiesPanel() {
  const song = useLibrary(selectSelectedSong);
  const score = useLibrary(selectSelectedScore);
  const renameRequest = useUi((s) => s.renameRequest);
  const titleRef = useRef<HTMLInputElement>(null);
  const handledRename = useRef(0);
  /** Opens the (possibly collapsed) Song section for a rename request. */
  const [songSectionSignal, setSongSectionSignal] = useState(0);
  const hasSong = !!song;

  // Edit ▸ Rename Song…: focus the title. Handled once per request, including
  // when the request had to open (mount) this panel first.
  useEffect(() => {
    if (!hasSong || renameRequest === 0 || renameRequest === handledRename.current) return;
    if (Date.now() - renameRequest > RENAME_REQUEST_TTL_MS) return;
    handledRename.current = renameRequest;
    setSongSectionSignal(renameRequest);
    // The dock shows the panel and the Song section opens (openSignal) within a
    // frame or two; try for a few frames until the field exists.
    let raf = 0;
    let frames = 0;
    const tryFocus = () => {
      const el = titleRef.current;
      if (el && el.isConnected) {
        el.focus();
        el.select();
      } else if (++frames < 20) raf = requestAnimationFrame(tryFocus);
    };
    raf = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(raf);
  }, [renameRequest, hasSong]);

  if (!song) {
    return (
      <div className="ot-panel" data-testid="properties-panel">
        <EmptyState icon={<Info size={22} strokeWidth={1.4} />} title="No song open">
          Select a song in Files to see and fix its properties.
        </EmptyState>
      </div>
    );
  }

  const stems = [...song.stems].sort((a, b) => STEM_ORDER.indexOf(a) - STEM_ORDER.indexOf(b));
  const sources = score ? Object.entries(score.sources) : [];
  const warnings = score?.warnings ?? [];

  return (
    <div className="ot-panel ot-props" data-testid="properties-panel">
      <div className="ot-panel-body">
        <Section id="props.song" title="Song" openSignal={songSectionSignal}>
          <dl className="ot-kv">
            <dt>Title</dt>
            <dd>
              <InlineText
                inputRef={titleRef}
                label="Title"
                value={song.title}
                onCommit={async (title) => {
                  if (!title) throw new Error('The title cannot be empty.');
                  await useLibrary.getState().patch(song.id, { title });
                }}
              />
            </dd>
            <dt>Artist</dt>
            <dd>
              <InlineText
                label="Artist"
                value={song.artist ?? ''}
                placeholder="Unknown artist"
                onCommit={(artist) => useLibrary.getState().patch(song.id, { artist: artist || null })}
              />
            </dd>
            <dt>File</dt>
            <dd className="ot-truncate" title={song.filename}>
              <span className="ot-truncate">{song.filename}</span>
            </dd>
            <dt>Imported</dt>
            <dd>{formatDateTime(song.created_at)}</dd>
          </dl>
        </Section>
        <Section id="props.analysis" title="Analysis" extra={score ? undefined : 'pending'}>
          <QuickFixes song={song} score={score} />
        </Section>
        <Section id="props.audio" title="Audio">
          <dl className="ot-kv">
            <dt>Duration</dt>
            <dd className="ot-value">{formatTime(song.duration_s, 3)}</dd>
            <dt>Sample rate</dt>
            <dd>{formatSampleRate(song.sample_rate)} · 16-bit</dd>
            <dt>Channels</dt>
            <dd>{formatChannels(song.channels)}</dd>
            <dt>File size</dt>
            <dd>{formatBytes(song.size_bytes)}</dd>
            <dt>Stems</dt>
            <dd>
              {stems.length ? (
                <span className="ot-stem-chips">
                  {stems.map((s) => (
                    <span key={s} className="ot-stem-chip" style={{ ['--chip-color' as string]: `var(--ot-stem-${s})` }}>
                      {s}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="ot-dim">{song.stages.separate.status === 'running' ? 'separating…' : 'none yet'}</span>
              )}
            </dd>
          </dl>
        </Section>
        <Section id="props.options" title="Analysis options" defaultOpen={false}>
          <SongOptions song={song} />
        </Section>
        <Section id="props.models" title="Models" extra={sources.length ? String(sources.length) : undefined}>
          {sources.length ? (
            <dl className="ot-kv">
              {sources.map(([stage, model]) => (
                <div key={stage} style={{ display: 'contents' }}>
                  <dt>{STAGE_INFO[stage as keyof typeof STAGE_INFO]?.label ?? stage.charAt(0).toUpperCase() + stage.slice(1)}</dt>
                  <dd className="ot-truncate" title={model}>
                    <span className="ot-truncate">{model}</span>
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <div className="ot-props-note">No analysis results yet.</div>
          )}
        </Section>
        <Section id="props.warnings" title="Warnings" extra={warnings.length ? String(warnings.length) : 'none'}>
          {warnings.length ? (
            <ul className="ot-warnings">
              {warnings.map((w, i) => (
                <li key={i}>
                  <TriangleAlert size={12} aria-hidden />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="ot-props-note">{score ? 'Nothing looks shaky.' : 'Warnings appear with the lead sheet.'}</div>
          )}
        </Section>
      </div>
    </div>
  );
}

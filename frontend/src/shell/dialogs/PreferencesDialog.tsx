/** Preferences: defaults for new imports, time display, layouts. */
import { useState } from 'react';
import clsx from 'clsx';
import { ChevronDown } from 'lucide-react';
import type { Quality } from '../../score/types';
import { useUi } from '../../state/ui';
import { useView, type TimeFormat } from '../../state/view';
import { LANGUAGES } from '../languages';
import { notify } from '../notify';
import { Dialog } from './Dialog';


const QUALITIES: { id: Quality; title: string; text: string }[] = [
  {
    id: 'best',
    title: 'Best: six stems',
    text: 'BS-RoFormer: vocals, drums, bass, guitar, piano, other. A few minutes per song.',
  },
  {
    id: 'fast',
    title: 'Fast: four stems',
    text: 'Demucs: vocals, drums, bass, other. Much quicker; no guitar or piano stem.',
  },
];

export function PreferencesDialog() {
  const prefs = useUi((s) => s.prefs);
  const [quality, setQuality] = useState<Quality>(prefs.quality);
  const [language, setLanguage] = useState<string | null>(prefs.language);
  const [timeFormat, setTimeFormat] = useState<TimeFormat>(useView.getState().timeFormat);
  const close = () => useUi.getState().setDialog('preferences', false);
  const save = () => {
    useUi.getState().setPrefs({ quality, language });
    useView.getState().setTimeFormat(timeFormat);
    close();
  };
  return (
    <Dialog
      title="Preferences"
      onClose={close}
      width={560}
      testId="preferences-dialog"
      footer={
        <>
          <button type="button" className="ot-btn" onClick={close}>
            Cancel
          </button>
          <button type="button" className="ot-btn is-primary" onClick={save}>
            OK
          </button>
        </>
      }
    >
      <section className="ot-pref-group">
        <h3>New imports</h3>
        <div className="ot-pref-row">
          <label>Stem separation</label>
          <div role="radiogroup" aria-label="Default separation quality">
            {QUALITIES.map((q) => (
              <label key={q.id} className={clsx('ot-radio-card', { 'is-checked': quality === q.id })}>
                <input
                  type="radio"
                  name="quality"
                  value={q.id}
                  checked={quality === q.id}
                  onChange={() => setQuality(q.id)}
                  {...(quality === q.id ? { 'data-autofocus': true } : {})}
                />
                <strong>{q.title}</strong>
                <span>{q.text}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="ot-pref-row">
          <label htmlFor="pref-language">Lyrics language</label>
          <div>
            <span className="ot-select-wrap" style={{ width: 240 }}>
              <select
                id="pref-language"
                className="ot-select"
                value={language ?? ''}
                onChange={(e) => setLanguage(e.target.value || null)}
              >
                {LANGUAGES.map(([code, name]) => (
                  <option key={code ?? 'auto'} value={code ?? ''}>
                    {name}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </span>
            <div className="ot-pref-hint">
              Telling the transcriber the language improves lyrics when the singing is unclear. Applies to songs you
              import from now on; existing songs keep their settings (change them in Properties and re-run Lyrics).
            </div>
          </div>
        </div>
      </section>
      <section className="ot-pref-group">
        <h3>Display</h3>
        <div className="ot-pref-row">
          <label>Time display</label>
          <div className="ot-seg" role="radiogroup" aria-label="Time display">
            <button
              type="button"
              role="radio"
              aria-checked={timeFormat === 'time'}
              className={clsx({ 'is-active': timeFormat === 'time' })}
              onClick={() => setTimeFormat('time')}
            >
              Decimal (m:ss.mmm)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={timeFormat === 'bars'}
              className={clsx({ 'is-active': timeFormat === 'bars' })}
              onClick={() => setTimeFormat('bars')}
            >
              Bars and Beats
            </button>
          </div>
        </div>
      </section>
      <section className="ot-pref-group">
        <h3>Workspaces</h3>
        <div className="ot-pref-row">
          <label>Panel layouts</label>
          <div>
            <button
              type="button"
              className="ot-btn"
              onClick={() => {
                useUi.getState().resetLayout('all');
                notify({ kind: 'success', title: 'Workspace layouts reset' });
              }}
            >
              Reset All Layouts
            </button>
            <div className="ot-pref-hint">Restores the Default, Arrange and Practice workspaces to their original panels.</div>
          </div>
        </div>
      </section>
    </Dialog>
  );
}

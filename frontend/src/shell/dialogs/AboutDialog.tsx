import { useEffect } from 'react';
import { version as appVersion } from '../../../package.json';
import { useUi } from '../../state/ui';
import { OvertoneMark } from '../Logo';
import { refreshSystem, useSystem } from '../system';
import { Dialog } from './Dialog';

const LIBRARIES: [string, string][] = [
  ['React, zustand', 'MIT'],
  ['dockview (panel layout)', 'MIT'],
  ['alphaTab (notation, tabs)', 'MPL-2.0'],
  ['Bravura music font', 'SIL OFL 1.1'],
  ['Sonivox EAS SoundFont', 'Apache-2.0'],
  ['Signalsmith Stretch', 'MIT'],
  ['pitchy, tonal, svguitar, chords-db', 'MIT'],
  ['Lucide icons', 'ISC'],
];

/** Models of the personal build (spec §3.3) with their licence status. */
const MODELS: [string, string, string][] = [
  ['Stem separation', 'BS-RoFormer SW via python-audio-separator', 'personal use only (weights)'],
  ['Stem separation (fast)', 'Demucs htdemucs', 'MIT code; weights unclear'],
  ['Beats & downbeats', 'Beat This!', 'MIT'],
  ['Chords', 'BTC / ISMIR-2019 large vocabulary', 'MIT'],
  ['Vocal pitch', 'SwiftF0', 'MIT'],
  ['Lyrics', 'Whisper large-v3-turbo (MLX)', 'MIT'],
  ['Piano notes', 'Transkun v2', 'MIT; trained on NC data'],
  ['Guitar & bass notes', 'Basic Pitch', 'Apache-2.0'],
];

export function AboutDialog() {
  const close = () => useUi.getState().setDialog('about', false);
  const backendVersion = useSystem((s) => s.info?.version ?? null);
  useEffect(() => {
    void refreshSystem();
  }, []);
  return (
    <Dialog
      title="About Overtone"
      onClose={close}
      width={540}
      testId="about-dialog"
      footer={
        <button type="button" className="ot-btn is-primary" data-autofocus onClick={close}>
          Close
        </button>
      }
    >
      <div className="ot-about-hero">
        <OvertoneMark size={44} />
        <div>
          <h1>Overtone</h1>
          <div className="ot-dim">
            Version {appVersion}
            {backendVersion ? ` · backend ${backendVersion}` : ' · backend not connected'}
          </div>
        </div>
      </div>
      <p>
        Turns any song into stems, readable notation (sheet music, chords and lyrics, guitar tabs) at the difficulty you
        choose, and listens while you practise. Everything runs on this Mac; audio never leaves it.
      </p>
      <p className="ot-dim">
        Personal, non-commercial build. Some model weights below are licensed for personal use only and must be replaced
        before any commercial release.
      </p>
      <table className="ot-about-table">
        <thead>
          <tr>
            <th>Stage</th>
            <th>Model</th>
            <th>Licence</th>
          </tr>
        </thead>
        <tbody>
          {MODELS.map(([stage, model, licence]) => (
            <tr key={stage}>
              <td>{stage}</td>
              <td>{model}</td>
              <td>{licence}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="ot-about-table" style={{ marginTop: 10 }}>
        <thead>
          <tr>
            <th>Open-source components</th>
            <th>Licence</th>
          </tr>
        </thead>
        <tbody>
          {LIBRARIES.map(([name, licence]) => (
            <tr key={name}>
              <td>{name}</td>
              <td>{licence}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}

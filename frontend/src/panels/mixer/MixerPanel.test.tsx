import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeEngine } from '../../audio/testing/fakeEngine';

const { fake } = vi.hoisted(() => ({ fake: { engine: null as FakeEngine | null } }));
vi.mock('../../audio/engine', async () => {
  const m = await import('../../audio/testing/fakeEngine');
  fake.engine = m.createFakeEngine();
  return { engine: fake.engine, createEngine: m.createFakeEngine };
});

import MixerPanel from './MixerPanel';

const STEMS = ['vocals', 'drums', 'bass', 'other'];

function engine(): FakeEngine {
  return fake.engine!;
}

beforeEach(async () => {
  await import('../../audio/engine');
  const e = engine();
  e.calls.length = 0;
  e.setState({
    songId: 'song',
    loaded: true,
    source: 'mix',
    availableStems: STEMS,
    pendingStems: [],
    stems: Object.fromEntries(STEMS.map((s) => [s, { gain: 1, muted: false, solo: false }])),
    mixChannel: { gain: 1, muted: false, solo: false },
    masterGain: 1,
  });
});

describe('MixerPanel', () => {
  it('shows a single Mix strip and the master for the mix source', () => {
    render(<MixerPanel />);
    expect(screen.getByTestId('strip-mix')).toBeTruthy();
    expect(screen.getByTestId('strip-master')).toBeTruthy();
    expect(screen.queryByTestId('strip-vocals')).toBeNull();
    // The mix strip has mute but no solo (nothing to solo against).
    expect(screen.getByTestId('mute-mix')).toBeTruthy();
    expect(screen.queryByTestId('solo-mix')).toBeNull();
    fireEvent.click(screen.getByTestId('mute-mix'));
    expect(engine().callsTo('setStem')).toEqual([['mix', { muted: true }]]);
  });

  it('shows one strip per stem, in order, for the stems source', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    const strips = screen.getAllByRole('group').map((g) => g.getAttribute('data-testid'));
    expect(strips).toEqual(['strip-vocals', 'strip-drums', 'strip-bass', 'strip-other', 'strip-master']);
    expect(screen.queryByTestId('strip-mix')).toBeNull();
  });

  it('mutes and solos stems; Alt-click solos exclusively', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    fireEvent.click(screen.getByTestId('mute-drums'));
    fireEvent.click(screen.getByTestId('solo-vocals'));
    expect(engine().callsTo('setStem')).toEqual([
      ['drums', { muted: true }],
      ['vocals', { solo: true }],
    ]);
    expect(screen.getByTestId('mute-drums').getAttribute('aria-pressed')).toBe('true');
    engine().calls.length = 0;
    fireEvent.click(screen.getByTestId('solo-bass'), { altKey: true });
    expect(engine().callsTo('setStem')).toEqual([
      ['vocals', { solo: false }],
      ['drums', { solo: false }],
      ['bass', { solo: true }],
      ['other', { solo: false }],
    ]);
  });

  it('dims strips silenced by another solo', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    fireEvent.click(screen.getByTestId('solo-vocals'));
    expect(screen.getByTestId('strip-drums').className).toMatch(/dimmed/);
    expect(screen.getByTestId('strip-vocals').className).not.toMatch(/dimmed/);
  });

  it('moves a fader with the keyboard and shows the dB readout', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    const fader = screen.getByTestId('fader-vocals');
    expect(fader.getAttribute('aria-valuetext')).toBe('+0.0 dB');
    fireEvent.keyDown(fader, { key: 'PageDown' });
    const [stem, patch] = engine().callsTo('setStem')[0] as [string, { gain: number }];
    expect(stem).toBe('vocals');
    expect(20 * Math.log10(patch.gain)).toBeCloseTo(-3, 6);
    expect(screen.getByTestId('readout-vocals').textContent).toBe('-3.0');
    // Double-click resets to unity.
    fireEvent.doubleClick(fader);
    expect(engine().getState().stems.vocals.gain).toBe(1);
  });

  it('accepts a typed dB value', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    fireEvent.doubleClick(screen.getByTestId('readout-bass'));
    const input = screen.getByLabelText('Bass gain in dB') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '-6' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(engine().getState().stems.bass.gain).toBeCloseTo(Math.pow(10, -6 / 20), 6);
  });

  it('applies a typed dB value when the field loses focus; Escape cancels', () => {
    act(() => engine().setState({ source: 'stems' }));
    render(<MixerPanel />);
    fireEvent.doubleClick(screen.getByTestId('readout-drums'));
    let input = screen.getByLabelText('Drums gain in dB') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '-12' } });
    fireEvent.blur(input);
    expect(engine().getState().stems.drums.gain).toBeCloseTo(Math.pow(10, -12 / 20), 6);
    expect(screen.queryByLabelText('Drums gain in dB')).toBeNull();
    // Escape: no change, and the blur that follows does not apply it either.
    fireEvent.doubleClick(screen.getByTestId('readout-drums'));
    input = screen.getByLabelText('Drums gain in dB') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '+3' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(engine().getState().stems.drums.gain).toBeCloseTo(Math.pow(10, -12 / 20), 6);
    // Nonsense is ignored; values above the fader's +6 dB are clamped.
    fireEvent.doubleClick(screen.getByTestId('readout-drums'));
    input = screen.getByLabelText('Drums gain in dB') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'loud' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(engine().getState().stems.drums.gain).toBeCloseTo(Math.pow(10, -12 / 20), 6);
    fireEvent.doubleClick(screen.getByTestId('readout-drums'));
    input = screen.getByLabelText('Drums gain in dB') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '+20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(engine().getState().stems.drums.gain).toBeCloseTo(Math.pow(10, 6 / 20), 6);
  });

  it('switches the source', () => {
    render(<MixerPanel />);
    fireEvent.click(screen.getByRole('radio', { name: 'Stems' }));
    expect(engine().callsTo('setSource')).toEqual([['stems']]);
  });

  it('disables the Stems source when the song has no stems', () => {
    act(() => engine().setState({ availableStems: [], stems: {} }));
    render(<MixerPanel />);
    expect((screen.getByRole('radio', { name: 'Stems' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows loading strips for stems that are still decoding', () => {
    act(() => engine().setState({ source: 'stems', availableStems: ['vocals'], pendingStems: ['drums'] }));
    render(<MixerPanel />);
    expect(screen.getByTestId('strip-drums').textContent).toContain('Loading');
    expect(screen.getByText('Loading stems…')).toBeTruthy();
  });

  it('has an empty state with no song', () => {
    act(() => engine().setState({ songId: null, loaded: false }));
    render(<MixerPanel />);
    expect(screen.getByText('No song loaded')).toBeTruthy();
    expect(screen.getByTestId('strip-master')).toBeTruthy();
  });
});

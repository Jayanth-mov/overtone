import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MidiInput, type MidiNoteEvent } from './midi';

type FakeInput = {
  id: string;
  name: string;
  manufacturer: string;
  state: 'connected' | 'disconnected';
  onmidimessage: null | ((e: { data: Uint8Array; timeStamp: number }) => void);
};

const inputs = new Map<string, FakeInput>();
const access = { inputs, outputs: new Map(), sysexEnabled: false, onstatechange: null as null | (() => void) };

function keyboard(id: string, state: FakeInput['state'] = 'connected'): FakeInput {
  const input: FakeInput = { id, name: id, manufacturer: 'Test', state, onmidimessage: null };
  inputs.set(id, input);
  return input;
}

function press(input: FakeInput, midi: number): void {
  input.onmidimessage?.({ data: new Uint8Array([0x90, midi, 100]), timeStamp: performance.now() });
}

describe('MidiInput', () => {
  beforeAll(() => {
    Object.defineProperty(navigator, 'requestMIDIAccess', { value: () => Promise.resolve(access), configurable: true });
  });
  afterAll(() => {
    delete (navigator as unknown as Record<string, unknown>).requestMIDIAccess;
  });

  it('listens to the chosen keyboard only, while it is connected', async () => {
    inputs.clear();
    const a = keyboard('keys-a');
    const b = keyboard('keys-b');
    const midi = new MidiInput();
    const got: MidiNoteEvent[] = [];
    midi.onNote((e) => got.push(e));
    await midi.request();
    expect(midi.support).toBe('granted');
    expect(midi.devices().map((d) => d.id)).toEqual(['keys-a', 'keys-b']);
    midi.select('keys-a');
    press(a, 60);
    press(b, 62);
    expect(got.map((e) => [e.inputId, e.midi])).toEqual([['keys-a', 60]]);
    expect(midi.listensToAll).toBe(false);
  });

  it('falls back to every input when the remembered keyboard is not connected', async () => {
    inputs.clear();
    const today = keyboard('keys-today');
    const midi = new MidiInput();
    const got: MidiNoteEvent[] = [];
    midi.onNote((e) => got.push(e));
    await midi.request();
    // Remembered from yesterday, not plugged in now: the keyboard in use must still be heard.
    midi.select('keys-yesterday');
    expect(midi.listensToAll).toBe(true);
    press(today, 64);
    expect(got.map((e) => e.midi)).toEqual([64]);
    // Plugged in but switched off (Chrome keeps it listed as disconnected): same.
    const old = keyboard('keys-old', 'disconnected');
    access.onstatechange?.();
    midi.select('keys-old');
    press(today, 65);
    expect(got.map((e) => e.midi)).toEqual([64, 65]);
    // Once it is connected again, only it counts.
    old.state = 'connected';
    access.onstatechange?.();
    press(today, 66);
    press(old, 67);
    expect(got.map((e) => e.midi)).toEqual([64, 65, 67]);
  });
});

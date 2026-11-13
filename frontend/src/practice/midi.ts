/**
 * Web MIDI input (Chrome/Edge). Delivers note-on/off with the event's
 * performance-clock timestamp, from one selected input or from all inputs.
 */

export interface MidiDevice {
  id: string;
  name: string;
  manufacturer: string;
  connected: boolean;
}

export type MidiSupport = 'unknown' | 'unsupported' | 'pending' | 'granted' | 'denied' | 'error';

export interface MidiNoteEvent {
  type: 'on' | 'off';
  midi: number;
  velocity: number;
  channel: number;
  /** performance.now() timeline (ms). */
  time: number;
  inputId: string;
}

export type ParsedMidi =
  | { type: 'on' | 'off'; midi: number; velocity: number; channel: number }
  | { type: 'cc'; controller: number; value: number; channel: number }
  | null;

/** Decode one MIDI message; note-on with velocity 0 is a note-off. */
export function parseMidiMessage(data: ArrayLike<number> | null | undefined): ParsedMidi {
  if (!data || data.length < 1) return null;
  const status = data[0] & 0xff;
  if (status < 0x80 || status >= 0xf0) return null;
  const kind = status & 0xf0;
  const channel = status & 0x0f;
  const d1 = (data[1] ?? 0) & 0x7f;
  const d2 = (data[2] ?? 0) & 0x7f;
  if (kind === 0x90) return d2 > 0 ? { type: 'on', midi: d1, velocity: d2, channel } : { type: 'off', midi: d1, velocity: 0, channel };
  if (kind === 0x80) return { type: 'off', midi: d1, velocity: d2, channel };
  if (kind === 0xb0) return { type: 'cc', controller: d1, value: d2, channel };
  return null;
}

type NoteListener = (e: MidiNoteEvent) => void;

export class MidiInput {
  support: MidiSupport;
  error: string | null = null;
  private access: MIDIAccess | null = null;
  private selected = 'all';
  private noteListeners = new Set<NoteListener>();
  private stateListeners = new Set<() => void>();
  private attached = new Map<string, MIDIInput>();
  private requesting: Promise<void> | null = null;

  constructor() {
    this.support = typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator ? 'unknown' : 'unsupported';
  }

  /** Ask for MIDI access (Chrome shows no prompt for non-sysex access on localhost). */
  request(): Promise<void> {
    if (this.support === 'unsupported' || this.access) return Promise.resolve();
    if (this.requesting) return this.requesting;
    this.support = 'pending';
    this.emitState();
    this.requesting = navigator
      .requestMIDIAccess({ sysex: false })
      .then((access) => {
        this.access = access;
        this.support = 'granted';
        this.error = null;
        access.onstatechange = () => {
          this.attachInputs();
          this.emitState();
        };
        this.attachInputs();
      })
      .catch((err: unknown) => {
        const name = err instanceof DOMException ? err.name : '';
        this.support = name === 'SecurityError' || name === 'NotAllowedError' ? 'denied' : 'error';
        this.error =
          this.support === 'denied'
            ? 'MIDI access was blocked. Allow it in Chrome’s site settings and reload.'
            : `Could not open MIDI: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        this.requesting = null;
        this.emitState();
      });
    return this.requesting;
  }

  devices(): MidiDevice[] {
    if (!this.access) return [];
    const list: MidiDevice[] = [];
    this.access.inputs.forEach((input) => {
      list.push({
        id: input.id,
        name: input.name || 'MIDI input',
        manufacturer: input.manufacturer || '',
        connected: input.state === 'connected',
      });
    });
    return list;
  }

  /** 'all' or an input id. */
  select(id: string): void {
    this.selected = id || 'all';
  }

  get selection(): string {
    return this.selected;
  }

  /**
   * True when notes from every input are used: 'all' is selected, or the
   * remembered input is not connected right now (unplugged, or a different
   * keyboard today). A stale choice must never silence the keyboard in use.
   */
  get listensToAll(): boolean {
    if (this.selected === 'all') return true;
    const input = this.access?.inputs.get(this.selected);
    return !input || input.state !== 'connected';
  }

  onNote(cb: NoteListener): () => void {
    this.noteListeners.add(cb);
    return () => this.noteListeners.delete(cb);
  }

  onState(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  dispose(): void {
    for (const input of this.attached.values()) input.onmidimessage = null;
    this.attached.clear();
    if (this.access) this.access.onstatechange = null;
    this.access = null;
    this.noteListeners.clear();
    this.stateListeners.clear();
  }

  private attachInputs(): void {
    if (!this.access) return;
    this.access.inputs.forEach((input) => {
      if (this.attached.get(input.id) === input) return;
      input.onmidimessage = (e) => this.handleMessage(input.id, e);
      this.attached.set(input.id, input);
    });
  }

  private handleMessage(inputId: string, e: MIDIMessageEvent): void {
    if (this.selected !== inputId && !this.listensToAll) return;
    const msg = parseMidiMessage(e.data);
    if (!msg || msg.type === 'cc') return;
    const now = performance.now();
    // Event timestamps are on the performance clock; distrust anything absurd.
    const ts = e.timeStamp > 0 && e.timeStamp <= now + 5 && e.timeStamp > now - 1000 ? e.timeStamp : now;
    const ev: MidiNoteEvent = { ...msg, time: ts, inputId };
    for (const cb of this.noteListeners) {
      try {
        cb(ev);
      } catch (err) {
        console.error('practice: MIDI listener failed', err);
      }
    }
  }

  private emitState(): void {
    for (const cb of this.stateListeners) cb();
  }
}

export type MidiConnectionState = 'idle' | 'connecting' | 'connected' | 'unsupported' | 'error';

export interface MidiPortInfo {
  readonly id: string;
  readonly name: string;
  readonly manufacturer: string;
  readonly state: 'connected' | 'disconnected';
  readonly type: 'input' | 'output';
}

export interface RawMidiFrame {
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly data: Uint8Array;
}

export interface NoteHitEvent {
  readonly type: 'note-hit';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  /** 1-indexed MIDI channel (1..16). */
  readonly channel: number;
  /** MIDI note number (0..127). */
  readonly note: number;
  /** Standard 7-bit velocity (1..127). */
  readonly velocity7: number;
  /** Combined 14-bit velocity when preceded by CC#88 within 15 ms, else `(velocity7 << 7)`. */
  readonly velocity14: number;
  /** True when `velocity14` includes a fresh CC#88 LSB prefix. */
  readonly hasHiResVelocity: boolean;
  /** Latest observed CC#4 hi-hat pedal position on this port/channel, or null if unseen. */
  readonly hiHatCc4: number | null;
  readonly raw: Uint8Array;
}

export interface NoteOffEvent {
  readonly type: 'note-off';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly channel: number;
  readonly note: number;
  readonly velocity7: number;
  readonly raw: Uint8Array;
}

export interface ControlChangeEvent {
  readonly type: 'cc';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly channel: number;
  readonly controller: number;
  readonly value: number;
  readonly raw: Uint8Array;
}

export interface PolyAftertouchEvent {
  readonly type: 'poly-aftertouch';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly channel: number;
  readonly note: number;
  readonly pressure: number;
  readonly raw: Uint8Array;
}

export interface MidiClockTickEvent {
  readonly type: 'clock-tick';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly raw: Uint8Array;
}

export type MidiTransportAction = 'start' | 'continue' | 'stop';

export interface MidiTransportEvent {
  readonly type: 'transport';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly action: MidiTransportAction;
  readonly raw: Uint8Array;
}

export interface MidiConnectOptions {
  /** Request SysEx access (`navigator.requestMIDIAccess({ sysex: true })`). Defaults to `false`. */
  readonly sysex?: boolean;
}

export interface SysexEvent {
  readonly type: 'sysex';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly raw: Uint8Array;
}

export interface UnknownMidiEvent {
  readonly type: 'other';
  readonly portId: string;
  readonly portName: string;
  readonly timestampMs: number;
  readonly status: number;
  readonly raw: Uint8Array;
}

export type MidiEvent =
  | NoteHitEvent
  | NoteOffEvent
  | ControlChangeEvent
  | PolyAftertouchEvent
  | MidiClockTickEvent
  | MidiTransportEvent
  | SysexEvent
  | UnknownMidiEvent;

export type MidiEventListener = (event: MidiEvent) => void;
export type MidiStateListener = () => void;

export interface MidiTransport {
  connect(options?: MidiConnectOptions): Promise<void>;
  disconnect(): void;
  isSysexEnabled(): boolean;
  getState(): MidiConnectionState;
  getError(): string | null;
  getInputs(): readonly MidiPortInfo[];
  getOutputs(): readonly MidiPortInfo[];
  /** Pass `null` to monitor all connected input ports. */
  setEnabledInputIds(ids: ReadonlySet<string> | null): void;
  send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number): void;
  subscribeEvents(listener: MidiEventListener): () => void;
  subscribeState(listener: MidiStateListener): () => void;
}

import { MidiMessageParser } from './parser';
import type {
  MidiConnectOptions,
  MidiConnectionState,
  MidiEvent,
  MidiEventListener,
  MidiPortInfo,
  MidiStateListener,
  MidiTransport,
} from './types';

export interface SentMidiMessage {
  readonly outputId: string;
  readonly bytes: readonly number[];
  readonly timestampMs: number | undefined;
}

export class MockMidiTransport implements MidiTransport {
  private state: MidiConnectionState = 'idle';
  private error: string | null = null;
  private sysexEnabled = false;
  private inputs: MidiPortInfo[] = [];
  private outputs: MidiPortInfo[] = [];
  private enabledInputIds: ReadonlySet<string> | null = null;
  private readonly parser = new MidiMessageParser();
  private readonly eventListeners = new Set<MidiEventListener>();
  private readonly stateListeners = new Set<MidiStateListener>();
  private readonly sentMessages: SentMidiMessage[] = [];

  constructor(
    initialInputs: readonly MidiPortInfo[] = [],
    initialOutputs: readonly MidiPortInfo[] = [],
  ) {
    this.inputs = [...initialInputs];
    this.outputs = [...initialOutputs];
  }

  async connect(options?: MidiConnectOptions): Promise<void> {
    this.state = 'connected';
    this.sysexEnabled = Boolean(options?.sysex);
    this.error = null;
    this.parser.reset();
    this.notifyState();
  }

  disconnect(): void {
    this.state = 'idle';
    this.sysexEnabled = false;
    this.error = null;
    this.parser.reset();
    this.notifyState();
  }

  isSysexEnabled(): boolean {
    return this.sysexEnabled;
  }

  getState(): MidiConnectionState {
    return this.state;
  }

  getError(): string | null {
    return this.error;
  }

  getInputs(): readonly MidiPortInfo[] {
    return this.inputs;
  }

  getOutputs(): readonly MidiPortInfo[] {
    return this.outputs;
  }

  setEnabledInputIds(ids: ReadonlySet<string> | null): void {
    this.enabledInputIds = ids === null ? null : new Set(ids);
  }

  send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number): void {
    this.sentMessages.push({
      outputId,
      bytes: Array.from(bytes),
      timestampMs,
    });
  }

  subscribeEvents(listener: MidiEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  subscribeState(listener: MidiStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  // Test & simulation helpers
  setPorts(inputs: readonly MidiPortInfo[], outputs: readonly MidiPortInfo[] = this.outputs): void {
    this.inputs = [...inputs];
    this.outputs = [...outputs];
    this.notifyState();
  }

  emitRaw(
    portId: string,
    bytes: readonly number[] | Uint8Array,
    timestampMs: number,
  ): MidiEvent | null {
    if (this.enabledInputIds !== null && !this.enabledInputIds.has(portId)) {
      return null;
    }
    const port = this.inputs.find((p) => p.id === portId);
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const parsed = this.parser.parse({
      portId,
      portName: port?.name ?? portId,
      timestampMs,
      data,
    });
    if (parsed !== null) {
      for (const listener of this.eventListeners) {
        listener(parsed);
      }
    }
    return parsed;
  }

  simulateNoteHit(options: {
    portId?: string;
    channel?: number;
    note: number;
    velocity7: number;
    velocityLsb?: number;
    timestampMs: number;
  }): void {
    const portId = options.portId ?? this.inputs[0]?.id ?? 'mock-input';
    const chNibble = Math.max(0, Math.min(15, (options.channel ?? 10) - 1));
    if (options.velocityLsb !== undefined) {
      this.emitRaw(portId, [0xb0 | chNibble, 88, options.velocityLsb], options.timestampMs - 0.5);
    }
    this.emitRaw(portId, [0x90 | chNibble, options.note, options.velocity7], options.timestampMs);
  }

  getSentMessages(): readonly SentMidiMessage[] {
    return this.sentMessages;
  }

  clearSentMessages(): void {
    this.sentMessages.length = 0;
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

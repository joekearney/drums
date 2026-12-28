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

function toPortInfo(port: MIDIPort): MidiPortInfo {
  return {
    id: port.id,
    name: port.name ?? '(unnamed)',
    manufacturer: port.manufacturer ?? '',
    state: port.state === 'connected' ? 'connected' : 'disconnected',
    type: port.type,
  };
}

export class WebMidiTransport implements MidiTransport {
  private access: MIDIAccess | null = null;
  private state: MidiConnectionState = 'idle';
  private error: string | null = null;
  private sysexEnabled = false;
  private inputs: MidiPortInfo[] = [];
  private outputs: MidiPortInfo[] = [];
  private enabledInputIds: ReadonlySet<string> | null = null;
  private connectGeneration = 0;
  private readonly parser = new MidiMessageParser();
  private readonly eventListeners = new Set<MidiEventListener>();
  private readonly stateListeners = new Set<MidiStateListener>();

  async connect(options?: MidiConnectOptions): Promise<void> {
    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      this.state = 'unsupported';
      this.sysexEnabled = false;
      this.error =
        'Web MIDI API is not available in this browser. Open in Chrome, Edge, or Brave on localhost/HTTPS.';
      this.notifyState();
      return;
    }

    const generation = ++this.connectGeneration;
    this.detachListeners();
    this.state = 'connecting';
    this.error = null;
    this.notifyState();

    try {
      const access = await navigator.requestMIDIAccess({ sysex: Boolean(options?.sysex) });
      if (generation !== this.connectGeneration) {
        return;
      }
      this.access = access;
      this.sysexEnabled = Boolean(access.sysexEnabled);
      this.state = 'connected';
      this.error = null;
      this.parser.reset();

      access.onstatechange = () => {
        this.syncPorts();
      };
      this.syncPorts();
    } catch (err) {
      if (generation !== this.connectGeneration) {
        return;
      }
      this.access = null;
      this.sysexEnabled = false;
      this.state = 'error';
      this.error = err instanceof Error ? err.message : String(err);
      this.inputs = [];
      this.outputs = [];
      this.notifyState();
    }
  }

  disconnect(): void {
    this.connectGeneration += 1;
    this.detachListeners();
    this.access = null;
    this.sysexEnabled = false;
    this.inputs = [];
    this.outputs = [];
    this.parser.reset();
    this.state = 'idle';
    this.error = null;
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
    const output = this.access?.outputs.get(outputId);
    if (!output) {
      return;
    }
    const payload = bytes instanceof Uint8Array ? Array.from(bytes) : [...bytes];
    output.send(payload, timestampMs);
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

  private syncPorts(): void {
    if (!this.access) {
      return;
    }

    const inputPorts = Array.from(this.access.inputs.values());
    const outputPorts = Array.from(this.access.outputs.values());

    for (const input of inputPorts) {
      input.onmidimessage = (event) => this.handleMessage(input, event);
    }

    this.inputs = inputPorts.map(toPortInfo);
    this.outputs = outputPorts.map(toPortInfo);
    this.notifyState();
  }

  private detachListeners(): void {
    if (!this.access) {
      return;
    }
    this.access.onstatechange = null;
    for (const input of this.access.inputs.values()) {
      input.onmidimessage = null;
    }
  }

  private handleMessage(port: MIDIInput, event: MIDIMessageEvent): void {
    if (this.enabledInputIds !== null && !this.enabledInputIds.has(port.id)) {
      return;
    }
    const data = event.data;
    if (!data || data.length === 0) {
      return;
    }
    const timestampMs =
      typeof event.timeStamp === 'number' && event.timeStamp > 0
        ? event.timeStamp
        : performance.now();

    const parsed = this.parser.parse({
      portId: port.id,
      portName: port.name ?? '(unnamed)',
      timestampMs,
      data,
    });
    if (parsed !== null) {
      this.emitEvent(parsed);
    }
  }

  private emitEvent(event: MidiEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

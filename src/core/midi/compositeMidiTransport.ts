import type {
  MidiConnectOptions,
  MidiConnectionState,
  MidiEventListener,
  MidiPortInfo,
  MidiStateListener,
  MidiTransport,
} from './types';

export class CompositeMidiTransport implements MidiTransport {
  private readonly primary: MidiTransport;
  private readonly secondary: readonly MidiTransport[];
  private readonly all: readonly MidiTransport[];
  private readonly eventListeners = new Set<MidiEventListener>();
  private readonly stateListeners = new Set<MidiStateListener>();
  private readonly childUnsubs: (() => void)[] = [];

  constructor(primary: MidiTransport, secondary: readonly MidiTransport[]) {
    this.primary = primary;
    this.secondary = [...secondary];
    this.all = [this.primary, ...this.secondary];

    for (const child of this.all) {
      this.childUnsubs.push(
        child.subscribeEvents((event) => {
          for (const listener of this.eventListeners) {
            listener(event);
          }
        }),
      );
      this.childUnsubs.push(
        child.subscribeState(() => {
          for (const listener of this.stateListeners) {
            listener();
          }
        }),
      );
    }
  }

  async connect(options?: MidiConnectOptions): Promise<void> {
    await this.primary.connect(options);
  }

  disconnect(): void {
    for (const child of this.all) {
      child.disconnect();
    }
  }

  dispose(): void {
    this.disconnect();
    while (this.childUnsubs.length > 0) {
      const unsub = this.childUnsubs.pop();
      unsub?.();
    }
  }

  isSysexEnabled(): boolean {
    return this.primary.isSysexEnabled();
  }

  getState(): MidiConnectionState {
    if (this.all.some((child) => child.getState() === 'connected')) {
      return 'connected';
    }
    return this.primary.getState();
  }

  getError(): string | null {
    if (this.secondary.some((child) => child.getState() === 'connected')) {
      return null;
    }
    return this.primary.getError();
  }

  getInputs(): readonly MidiPortInfo[] {
    const inputs: MidiPortInfo[] = [];
    for (const child of this.all) {
      inputs.push(...child.getInputs());
    }
    return inputs;
  }

  getOutputs(): readonly MidiPortInfo[] {
    const outputs: MidiPortInfo[] = [];
    for (const child of this.all) {
      outputs.push(...child.getOutputs());
    }
    return outputs;
  }

  setEnabledInputIds(ids: ReadonlySet<string> | null): void {
    for (const child of this.all) {
      child.setEnabledInputIds(ids);
    }
  }

  send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number): void {
    const owner =
      this.all.find((child) => child.getOutputs().some((port) => port.id === outputId)) ??
      this.primary;
    owner.send(outputId, bytes, timestampMs);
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
}

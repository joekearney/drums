import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MidiEvent } from './types';
import { WebMidiTransport } from './webMidiTransport';

interface FakeInputPort {
  id: string;
  name: string;
  manufacturer: string;
  state: 'connected' | 'disconnected';
  type: 'input';
  onmidimessage: ((event: { data: Uint8Array; timeStamp: number }) => void) | null;
}

interface FakeMidiAccess {
  sysexEnabled: boolean;
  inputs: Map<string, FakeInputPort>;
  outputs: Map<string, never>;
  onstatechange: (() => void) | null;
}

function createFakeAccess(): { access: FakeMidiAccess; input: FakeInputPort } {
  const input: FakeInputPort = {
    id: 'v51-in',
    name: 'V51',
    manufacturer: 'Roland',
    state: 'connected',
    type: 'input',
    onmidimessage: null,
  };
  const access: FakeMidiAccess = {
    sysexEnabled: false,
    inputs: new Map([[input.id, input]]),
    outputs: new Map<string, never>(),
    onstatechange: null,
  };
  return { access, input };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('WebMidiTransport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores stale connect() resolutions after disconnect() (React StrictMode race)', async () => {
    const firstDeferred = createDeferred<FakeMidiAccess>();
    const secondDeferred = createDeferred<FakeMidiAccess>();
    const first = createFakeAccess();
    const second = createFakeAccess();

    let callCount = 0;
    vi.stubGlobal('navigator', {
      requestMIDIAccess: vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? firstDeferred.promise : secondDeferred.promise;
      }),
    });

    const transport = new WebMidiTransport();
    const received: MidiEvent[] = [];
    transport.subscribeEvents((ev) => received.push(ev));

    // Simulate StrictMode: mount #1 -> unmount -> mount #2.
    const connect1 = transport.connect({ sysex: false });
    transport.disconnect();
    const connect2 = transport.connect({ sysex: false });

    // Both async requests resolve.
    firstDeferred.resolve(first.access);
    secondDeferred.resolve(second.access);
    await Promise.all([connect1, connect2]);

    // Stale first access must not have an attached handler.
    expect(first.input.onmidimessage).toBeNull();
    expect(second.input.onmidimessage).not.toBeNull();

    // Emit the same physical Note-On frame on both wrappers.
    const frame = { data: new Uint8Array([0x99, 38, 100]), timeStamp: 1234.5 };
    first.input.onmidimessage?.(frame);
    second.input.onmidimessage?.(frame);

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe('note-hit');
  });
});

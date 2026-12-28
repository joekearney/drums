import { describe, expect, it, vi } from 'vitest';
import { MockMidiTransport } from './mockMidiTransport';
import type { MidiEvent, MidiPortInfo } from './types';

const V51_IN: MidiPortInfo = {
  id: 'v51-in',
  name: 'V51',
  manufacturer: 'Roland',
  state: 'connected',
  type: 'input',
};

const OTHER_IN: MidiPortInfo = {
  id: 'other-in',
  name: 'Scarlett 16i16',
  manufacturer: 'Focusrite',
  state: 'connected',
  type: 'input',
};

const V51_OUT: MidiPortInfo = {
  id: 'v51-out',
  name: 'V51',
  manufacturer: 'Roland',
  state: 'connected',
  type: 'output',
};

describe('MockMidiTransport', () => {
  it('manages connect/disconnect lifecycle and notifies state listeners', async () => {
    const transport = new MockMidiTransport([V51_IN], [V51_OUT]);
    const onState = vi.fn();
    const unsub = transport.subscribeState(onState);

    expect(transport.getState()).toBe('idle');
    expect(transport.isSysexEnabled()).toBe(false);
    await transport.connect();
    expect(transport.getState()).toBe('connected');
    expect(transport.isSysexEnabled()).toBe(false);
    expect(onState).toHaveBeenCalledTimes(1);

    transport.disconnect();
    expect(transport.getState()).toBe('idle');
    expect(onState).toHaveBeenCalledTimes(2);

    await transport.connect({ sysex: true });
    expect(transport.isSysexEnabled()).toBe(true);
    transport.disconnect();
    expect(transport.isSysexEnabled()).toBe(false);

    unsub();
    await transport.connect();
    expect(onState).toHaveBeenCalledTimes(4);
  });

  it('filters incoming events by enabled input port IDs', async () => {
    const transport = new MockMidiTransport([V51_IN, OTHER_IN], [V51_OUT]);
    await transport.connect();

    const received: MidiEvent[] = [];
    const unsub = transport.subscribeEvents((ev) => received.push(ev));

    transport.setEnabledInputIds(new Set(['v51-in']));
    transport.emitRaw('other-in', [0x99, 36, 100], 100);
    expect(received).toHaveLength(0);

    transport.simulateNoteHit({
      portId: 'v51-in',
      note: 38,
      velocity7: 110,
      velocityLsb: 52,
      timestampMs: 200,
    });
    expect(received).toHaveLength(2); // CC#88 + NoteOn
    expect(received[1]).toMatchObject({
      type: 'note-hit',
      note: 38,
      velocity7: 110,
      velocity14: (110 << 7) | 52,
      hasHiResVelocity: true,
    });

    unsub();
    transport.simulateNoteHit({ portId: 'v51-in', note: 36, velocity7: 90, timestampMs: 300 });
    expect(received).toHaveLength(2);
  });

  it('records outbound MIDI messages', () => {
    const transport = new MockMidiTransport([], [V51_OUT]);
    transport.send('v51-out', [0xfa], 500);
    transport.send('v51-out', new Uint8Array([0xf8]), 520);
    expect(transport.getSentMessages()).toEqual([
      { outputId: 'v51-out', bytes: [0xfa], timestampMs: 500 },
      { outputId: 'v51-out', bytes: [0xf8], timestampMs: 520 },
    ]);
  });
});

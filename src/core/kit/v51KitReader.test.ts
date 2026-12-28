import { describe, expect, it } from 'vitest';
import { MockMidiTransport, type MidiPortInfo } from '../midi';
import {
  addRolandAddress,
  addressToLinear7Bit,
  buildRolandDt1,
  encodeNibbles4,
  linear7BitToAddress,
  parseRolandDt1,
  type RolandAddress,
} from './rolandSysex';
import {
  V51KitReader,
  V51_CURRENT_ADDR,
  V51_KIT_MIDI_BYTE_LENGTH,
  V51_KIT_MIDI_CHANNELS_OFFSET,
  V51_KIT_MIDI_NOTE_SLOTS,
  V51_KIT_MIDI_OFFSET,
  V51_KIT_NAME_OFFSET,
  V51_KIT_TEMPO_OFFSET,
  V51_MODEL_ID,
  getV51KitBaseAddress,
  parseV51KitMidiBlock,
} from './v51KitReader';

const V51_IN: MidiPortInfo = {
  id: 'v51-in',
  name: 'V51',
  manufacturer: 'Roland',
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

function makeKitMidiPayload(): Uint8Array {
  const bytes = new Uint8Array(V51_KIT_MIDI_BYTE_LENGTH);
  // Fill all 39 note slots with OFF (128) first, then populate key slots.
  for (let i = 0; i < V51_KIT_MIDI_NOTE_SLOTS.length; i += 1) {
    bytes.set(encodeNibbles4(128), i * 4);
  }
  bytes.set(encodeNibbles4(36), 0 * 4); // Kick
  bytes.set(encodeNibbles4(38), 1 * 4); // Snare Head
  bytes.set(encodeNibbles4(40), 2 * 4); // Snare Rim
  bytes.set(encodeNibbles4(48), 11 * 4); // Tom 1 Head
  bytes.set(encodeNibbles4(46), 19 * 4); // Hi-Hat Open Bow
  bytes.set(encodeNibbles4(26), 20 * 4); // Hi-Hat Open Edge
  bytes.set(encodeNibbles4(44), 23 * 4); // Hi-Hat Pedal
  bytes.set(encodeNibbles4(55), 25 * 4); // Crash 1 Edge
  bytes.set(encodeNibbles4(51), 28 * 4); // Ride Bow
  bytes.set(encodeNibbles4(53), 30 * 4); // Ride Bell

  // Channels: 16 = GLOBAL, 9 = Ch10, 10 = Ch11
  bytes.fill(16, V51_KIT_MIDI_CHANNELS_OFFSET);
  bytes[V51_KIT_MIDI_CHANNELS_OFFSET + 0] = 9; // Kick -> Ch10
  bytes[V51_KIT_MIDI_CHANNELS_OFFSET + 1] = 9; // Snare Head -> Ch10
  bytes[V51_KIT_MIDI_CHANNELS_OFFSET + 2] = 10; // Snare Rim -> Ch11
  return bytes;
}

describe('parseV51KitMidiBlock', () => {
  it('decodes all 39 note slots, omits OFF (128) entries, and maps per-pad channels', () => {
    const payload = makeKitMidiPayload();
    const parsed = parseV51KitMidiBlock(payload);

    expect(parsed.offCount).toBe(29);
    expect(parsed.noteMap[36]).toMatchObject({ id: 'kick', groupId: 'kick', channel: 10 });
    expect(parsed.noteMap[38]).toMatchObject({ id: 'snare-head', groupId: 'snare', channel: 10 });
    expect(parsed.noteMap[40]).toMatchObject({ id: 'snare-rim', groupId: 'snare', channel: 11 });
    expect(parsed.noteMap[44]).toMatchObject({
      id: 'hihat-pedal',
      groupId: 'hihat-foot',
      defaultIncluded: false,
      channel: null,
    });
    expect(parsed.noteMap[53]).toMatchObject({
      id: 'ride-bell',
      groupId: 'cymbals',
      channel: null,
    });
    expect(Object.keys(parsed.noteMap)).toHaveLength(10);
  });
});

describe('V51KitReader', () => {
  it('fails cleanly when SysEx is not enabled on the transport', async () => {
    const transport = new MockMidiTransport([V51_IN], [V51_OUT]);
    await transport.connect(); // sysex: false
    const reader = new V51KitReader();

    await expect(reader.readCurrentKit(transport, { interPacketDelayMs: 0 })).rejects.toThrow(
      /SysEx permission is not enabled/i,
    );
  });

  it('derives KitProfile over RQ1, deduplicates duplicate DT1 frames, and reassembles split replies', async () => {
    const transport = new MockMidiTransport([V51_IN], [V51_OUT]);
    await transport.connect({ sysex: true });

    const kitIndex = 113; // Kit #114
    const kitBase = getV51KitBaseAddress(kitIndex);
    const kitNameBytes = Array.from('TD516 Practice  ', (ch) => ch.charCodeAt(0));
    const kitMidiPayload = makeKitMidiPayload();

    const originalSend = transport.send.bind(transport);
    transport.send = (outputId, bytes, timestampMs) => {
      originalSend(outputId, bytes, timestampMs);
      const arr = Uint8Array.from(bytes);

      // Respond to Universal Identity Request
      if (arr[0] === 0xf0 && arr[1] === 0x7e && arr[3] === 0x06 && arr[4] === 0x01) {
        queueMicrotask(() => {
          transport.emitRaw(
            V51_IN.id,
            [
              0xf0, 0x7e, 0x10, 0x06, 0x02, 0x41, 0x01, 0x06, 0x02, 0x00, 0x00, 0x02, 0x01, 0x00,
              0xf7,
            ],
            10,
          );
        });
        return;
      }

      // Respond to Roland RQ1
      if (arr[0] === 0xf0 && arr[1] === 0x41 && arr[6] === 0x11) {
        const addr: RolandAddress = [arr[7]!, arr[8]!, arr[9]!, arr[10]!];
        const linear = addressToLinear7Bit(addr);

        if (linear === addressToLinear7Bit(V51_CURRENT_ADDR)) {
          const reply = buildRolandDt1({
            deviceId: 0x10,
            modelId: V51_MODEL_ID,
            address: V51_CURRENT_ADDR,
            data: encodeNibbles4(kitIndex),
          });
          queueMicrotask(() => {
            // Emit duplicate DT1 frames at the same timestamp (observed V51 quirk).
            transport.emitRaw(V51_IN.id, reply, 20);
            transport.emitRaw(V51_IN.id, reply, 20);
          });
          return;
        }

        if (linear === addressToLinear7Bit(addRolandAddress(kitBase, V51_KIT_NAME_OFFSET))) {
          const reply = buildRolandDt1({
            deviceId: 0x10,
            modelId: V51_MODEL_ID,
            address: addr,
            data: kitNameBytes,
          });
          queueMicrotask(() => transport.emitRaw(V51_IN.id, reply, 30));
          return;
        }

        if (linear === addressToLinear7Bit(addRolandAddress(kitBase, V51_KIT_TEMPO_OFFSET))) {
          const reply = buildRolandDt1({
            deviceId: 0x10,
            modelId: V51_MODEL_ID,
            address: addr,
            data: encodeNibbles4(1225), // 122.5 BPM
          });
          queueMicrotask(() => transport.emitRaw(V51_IN.id, reply, 40));
          return;
        }

        if (linear === addressToLinear7Bit(addRolandAddress(kitBase, V51_KIT_MIDI_OFFSET))) {
          // Split [KitMidi] across two DT1 frames to verify reassembly.
          const mid = 128;
          const part1 = buildRolandDt1({
            deviceId: 0x10,
            modelId: V51_MODEL_ID,
            address: addr,
            data: kitMidiPayload.subarray(0, mid),
          });
          const part2 = buildRolandDt1({
            deviceId: 0x10,
            modelId: V51_MODEL_ID,
            address: linear7BitToAddress(linear + mid),
            data: kitMidiPayload.subarray(mid),
          });
          // Sanity check our generated test fixture
          expect(parseRolandDt1(part1, V51_MODEL_ID)?.checksumValid).toBe(true);
          queueMicrotask(() => {
            transport.emitRaw(V51_IN.id, part1, 50);
            transport.emitRaw(V51_IN.id, part1, 50); // duplicate chunk
            transport.emitRaw(V51_IN.id, part2, 51);
          });
        }
      }
    };

    const reader = new V51KitReader();
    expect(reader.canRead([V51_IN], [V51_OUT])).toBe(true);

    const result = await reader.readCurrentKit(transport, {
      timeoutMs: 500,
      interPacketDelayMs: 0,
    });

    expect(result.kitNumber).toBe(114);
    expect(result.kitName).toBe('TD516 Practice');
    expect(result.kitTempoBpm).toBe(122.5);
    expect(result.identity?.firmwareLabel).toBe('2.01');
    expect(result.profile.id).toBe('v51-kit-114');
    expect(result.profile.source).toBe('hardware');
    expect(result.profile.noteMap[36]?.label).toBe('Kick');
    expect(result.profile.noteMap[38]?.channel).toBe(10);
    expect(result.profile.noteMap[40]?.channel).toBe(11);
    expect(result.profile.noteMap[44]?.groupId).toBe('hihat-foot');
  });

  it('rejects with actionable help on timeout', async () => {
    const transport = new MockMidiTransport([V51_IN], [V51_OUT]);
    await transport.connect({ sysex: true });
    const reader = new V51KitReader();

    await expect(
      reader.readCurrentKit(transport, {
        timeoutMs: 20,
        interPacketDelayMs: 0,
      }),
    ).rejects.toThrow(/Receive Exclusive = ON/i);
  });
});

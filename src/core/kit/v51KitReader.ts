import type { MidiPortInfo, MidiTransport } from '../midi';
import type {
  HardwareIdentity,
  HardwareKitReadOptions,
  HardwareKitReadResult,
  HardwareKitReader,
} from './hardwareKitReader';
import {
  ROLAND_BROADCAST_DEVICE_ID,
  ROLAND_DEFAULT_DEVICE_ID,
  ROLAND_MANUFACTURER_ID,
  addRolandAddress,
  addressToLinear7Bit,
  buildRolandRq1,
  buildUniversalIdentityRequest,
  decodeAscii,
  decodeNibbles4,
  linear7BitToAddress,
  parseRolandDt1,
  parseUniversalIdentityReply,
  scaleRolandAddress,
  type RolandAddress,
  type RolandModelId,
} from './rolandSysex';
import type { InstrumentGroupId, KitProfile, PadArticulation } from './types';

export const V51_MODEL_ID: RolandModelId = [0x01, 0x06, 0x01];
export const V51_CURRENT_ADDR: RolandAddress = [0x00, 0x00, 0x00, 0x00];
export const V51_CURRENT_SIZE: RolandAddress = [0x00, 0x00, 0x00, 0x04];
export const V51_KIT1_BASE_ADDR: RolandAddress = [0x04, 0x00, 0x00, 0x00];
export const V51_KIT_STRIDE: RolandAddress = [0x00, 0x04, 0x00, 0x00];
export const V51_KIT_NAME_OFFSET: RolandAddress = [0x00, 0x00, 0x00, 0x00];
export const V51_KIT_NAME_SIZE: RolandAddress = [0x00, 0x00, 0x00, 0x10];
export const V51_KIT_TEMPO_OFFSET: RolandAddress = [0x00, 0x00, 0x00, 0x6c];
export const V51_KIT_TEMPO_SIZE: RolandAddress = [0x00, 0x00, 0x00, 0x04];
export const V51_KIT_MIDI_OFFSET: RolandAddress = [0x00, 0x00, 0x02, 0x00];
/** Total `[KitMidi]` byte count = 212 (`00 00 01 54` in 7-bit address math). */
export const V51_KIT_MIDI_SIZE: RolandAddress = [0x00, 0x00, 0x01, 0x54];
export const V51_KIT_MIDI_BYTE_LENGTH = 212;
/** Linear byte offset where the 28 per-pad MIDI channel bytes start (`01 38`). */
export const V51_KIT_MIDI_CHANNELS_OFFSET = 184;
export const V51_NOTE_OFF_SENTINEL = 128;

const V51_PORT_PATTERN = /v51|roland/i;
const DEFAULT_TIMEOUT_MS = 1200;
const DEFAULT_INTER_PACKET_DELAY_MS = 25;

interface V51NoteSlot {
  readonly id: string;
  readonly label: string;
  readonly groupId: InstrumentGroupId;
  readonly defaultIncluded: boolean;
  /** Index into the 28-entry per-pad MIDI channel table (`01 38..01 53`). */
  readonly channelSlot: number;
}

/**
 * Exact 39-slot `[KitMidi]` pad note table from V51 MIDI Implementation v2.00 (pp. 25–27),
 * covering offsets `00 00..01 1B` (156 bytes = 39 × 4-nibble values).
 */
export const V51_KIT_MIDI_NOTE_SLOTS: readonly V51NoteSlot[] = [
  { id: 'kick', label: 'Kick', groupId: 'kick', defaultIncluded: true, channelSlot: 0 },
  {
    id: 'snare-head',
    label: 'Snare Head',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  { id: 'snare-rim', label: 'Snare Rim', groupId: 'snare', defaultIncluded: true, channelSlot: 2 },
  {
    id: 'snare-brush',
    label: 'Snare Brush',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-xstick',
    label: 'Snare Cross-Stick',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-throw-on',
    label: 'Snare Throw On',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-throw-off',
    label: 'Snare Throw Off',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-throw-off-head',
    label: 'Snare Throw-Off Head',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-throw-off-rim',
    label: 'Snare Throw-Off Rim',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 2,
  },
  {
    id: 'snare-throw-off-xstick',
    label: 'Snare Throw-Off XStick',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  {
    id: 'snare-throw-off-brush',
    label: 'Snare Throw-Off Brush',
    groupId: 'snare',
    defaultIncluded: true,
    channelSlot: 1,
  },
  { id: 'tom1-head', label: 'Tom 1 Head', groupId: 'toms', defaultIncluded: true, channelSlot: 3 },
  { id: 'tom1-rim', label: 'Tom 1 Rim', groupId: 'toms', defaultIncluded: true, channelSlot: 4 },
  { id: 'tom2-head', label: 'Tom 2 Head', groupId: 'toms', defaultIncluded: true, channelSlot: 5 },
  { id: 'tom2-rim', label: 'Tom 2 Rim', groupId: 'toms', defaultIncluded: true, channelSlot: 6 },
  { id: 'tom3-head', label: 'Tom 3 Head', groupId: 'toms', defaultIncluded: true, channelSlot: 7 },
  { id: 'tom3-rim', label: 'Tom 3 Rim', groupId: 'toms', defaultIncluded: true, channelSlot: 8 },
  { id: 'tom4-head', label: 'Tom 4 Head', groupId: 'toms', defaultIncluded: true, channelSlot: 9 },
  { id: 'tom4-rim', label: 'Tom 4 Rim', groupId: 'toms', defaultIncluded: true, channelSlot: 10 },
  {
    id: 'hihat-open-bow',
    label: 'Hi-Hat Open Bow',
    groupId: 'hihat-stick',
    defaultIncluded: true,
    channelSlot: 11,
  },
  {
    id: 'hihat-open-edge',
    label: 'Hi-Hat Open Edge',
    groupId: 'hihat-stick',
    defaultIncluded: true,
    channelSlot: 12,
  },
  {
    id: 'hihat-closed-bow',
    label: 'Hi-Hat Closed Bow',
    groupId: 'hihat-stick',
    defaultIncluded: true,
    channelSlot: 11,
  },
  {
    id: 'hihat-closed-edge',
    label: 'Hi-Hat Closed Edge',
    groupId: 'hihat-stick',
    defaultIncluded: true,
    channelSlot: 12,
  },
  {
    id: 'hihat-pedal',
    label: 'Hi-Hat Pedal (Chick)',
    groupId: 'hihat-foot',
    defaultIncluded: false,
    channelSlot: 11,
  },
  {
    id: 'crash1-bow',
    label: 'Crash 1 Bow',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 13,
  },
  {
    id: 'crash1-edge',
    label: 'Crash 1 Edge',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 14,
  },
  {
    id: 'crash2-bow',
    label: 'Crash 2 Bow',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 15,
  },
  {
    id: 'crash2-edge',
    label: 'Crash 2 Edge',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 16,
  },
  {
    id: 'ride-bow',
    label: 'Ride Bow',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 17,
  },
  {
    id: 'ride-edge',
    label: 'Ride Edge',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 18,
  },
  {
    id: 'ride-bell',
    label: 'Ride Bell',
    groupId: 'cymbals',
    defaultIncluded: true,
    channelSlot: 19,
  },
  {
    id: 'aux1-head',
    label: 'Aux 1 Head',
    groupId: 'other',
    defaultIncluded: true,
    channelSlot: 20,
  },
  { id: 'aux1-rim', label: 'Aux 1 Rim', groupId: 'other', defaultIncluded: true, channelSlot: 21 },
  {
    id: 'aux2-head',
    label: 'Aux 2 Head',
    groupId: 'other',
    defaultIncluded: true,
    channelSlot: 22,
  },
  { id: 'aux2-rim', label: 'Aux 2 Rim', groupId: 'other', defaultIncluded: true, channelSlot: 23 },
  {
    id: 'aux3-head',
    label: 'Aux 3 Head',
    groupId: 'other',
    defaultIncluded: true,
    channelSlot: 24,
  },
  { id: 'aux3-rim', label: 'Aux 3 Rim', groupId: 'other', defaultIncluded: true, channelSlot: 25 },
  {
    id: 'aux4-head',
    label: 'Aux 4 Head',
    groupId: 'other',
    defaultIncluded: true,
    channelSlot: 26,
  },
  { id: 'aux4-rim', label: 'Aux 4 Rim', groupId: 'other', defaultIncluded: true, channelSlot: 27 },
];

export function getV51KitBaseAddress(kitIndex: number): RolandAddress {
  const clamped = Math.max(0, Math.min(199, Math.floor(kitIndex)));
  return addRolandAddress(V51_KIT1_BASE_ADDR, scaleRolandAddress(V51_KIT_STRIDE, clamped));
}

export interface ParsedV51KitMidi {
  readonly noteMap: Record<number, PadArticulation>;
  readonly channelsBySlot: readonly (number | null)[];
  readonly offCount: number;
}

export function parseV51KitMidiBlock(bytes: Uint8Array): ParsedV51KitMidi {
  if (bytes.length < V51_KIT_MIDI_BYTE_LENGTH) {
    throw new Error(
      `Incomplete V51 [KitMidi] block: expected ${V51_KIT_MIDI_BYTE_LENGTH} bytes, got ${bytes.length}.`,
    );
  }

  const channelsBySlot: (number | null)[] = [];
  for (let slot = 0; slot < 28; slot += 1) {
    const rawCh = bytes[V51_KIT_MIDI_CHANNELS_OFFSET + slot] ?? 16;
    channelsBySlot.push(rawCh >= 0 && rawCh <= 15 ? rawCh + 1 : null);
  }

  const noteMap: Record<number, PadArticulation> = {};
  let offCount = 0;

  for (let i = 0; i < V51_KIT_MIDI_NOTE_SLOTS.length; i += 1) {
    const slot = V51_KIT_MIDI_NOTE_SLOTS[i];
    if (!slot) continue;
    const base = i * 4;
    const b0 = bytes[base] ?? 0;
    const b1 = bytes[base + 1] ?? 0;
    const b2 = bytes[base + 2] ?? 0;
    const b3 = bytes[base + 3] ?? 0;
    const note = decodeNibbles4(b0, b1, b2, b3);

    if (note >= V51_NOTE_OFF_SENTINEL || note < 0 || note > 127) {
      offCount += 1;
      continue;
    }

    // Preserve first slot when two articulations share a MIDI note number.
    if (noteMap[note] === undefined) {
      noteMap[note] = {
        id: slot.id,
        label: slot.label,
        groupId: slot.groupId,
        defaultIncluded: slot.defaultIncluded,
        channel: channelsBySlot[slot.channelSlot] ?? null,
      };
    }
  }

  return { noteMap, channelsBySlot, offCount };
}

export function buildV51KitProfile(params: {
  readonly kitNumber: number;
  readonly kitName: string;
  readonly kitTempoBpm: number | null;
  readonly noteMap: Readonly<Record<number, PadArticulation>>;
  readonly identity: HardwareIdentity | null;
}): KitProfile {
  const cleanName = params.kitName.length > 0 ? params.kitName : `Kit #${params.kitNumber}`;
  return {
    id: `v51-kit-${params.kitNumber}`,
    name: `V51 #${params.kitNumber}: ${cleanName}`,
    description: `Auto-derived from Roland V51 via RQ1 SysEx${
      params.identity ? ` (fw ${params.identity.firmwareLabel})` : ''
    }.`,
    source: 'hardware',
    noteMap: { ...params.noteMap },
    hardwareMeta: {
      manufacturer: 'Roland',
      model: 'V51',
      kitNumber: params.kitNumber,
      kitName: cleanName,
      firmware: params.identity?.firmwareLabel,
      kitTempoBpm: params.kitTempoBpm ?? undefined,
    },
  };
}

function findMatchingPort(
  ports: readonly MidiPortInfo[],
  explicitId: string | undefined,
): MidiPortInfo | null {
  if (explicitId) {
    return ports.find((p) => p.id === explicitId && p.state === 'connected') ?? null;
  }
  return (
    ports.find(
      (p) => p.state === 'connected' && V51_PORT_PATTERN.test(`${p.name} ${p.manufacturer}`),
    ) ?? null
  );
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function v51TimeoutHelp(label: string): Error {
  return new Error(
    `Timed out waiting for V51 SysEx reply (${label}). Verify [SETUP] → SYSTEM MIDI → BASIC: ` +
      `MIDI Tx/Rx Sw = ON, Receive Exclusive = ON, and use standalone Chrome/Edge/Brave.`,
  );
}

export class V51KitReader implements HardwareKitReader {
  readonly id = 'roland-v51-rq1';
  readonly label = 'Roland V51 (RQ1 SysEx)';

  canRead(inputs: readonly MidiPortInfo[], outputs: readonly MidiPortInfo[]): boolean {
    const input = findMatchingPort(inputs, undefined);
    const output = findMatchingPort(outputs, undefined);
    return input !== null && output !== null;
  }

  async readCurrentKit(
    transport: MidiTransport,
    options?: HardwareKitReadOptions,
  ): Promise<HardwareKitReadResult> {
    if (!transport.isSysexEnabled()) {
      throw new Error(
        'SysEx permission is not enabled on the active MIDI connection. Reconnect with SysEx enabled to sync from the V51.',
      );
    }

    const inputPort = findMatchingPort(transport.getInputs(), options?.inputPortId);
    const outputPort = findMatchingPort(transport.getOutputs(), options?.outputPortId);
    if (!inputPort || !outputPort) {
      throw new Error('Could not find a connected Roland V51 MIDI input/output port pair.');
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const interPacketDelayMs = options?.interPacketDelayMs ?? DEFAULT_INTER_PACKET_DELAY_MS;

    const identity = await this.queryIdentity(
      transport,
      inputPort.id,
      outputPort.id,
      options?.deviceId ?? ROLAND_BROADCAST_DEVICE_ID,
      timeoutMs,
    );

    const deviceId =
      options?.deviceId ??
      (identity && identity.manufacturerId === ROLAND_MANUFACTURER_ID
        ? identity.deviceId
        : ROLAND_DEFAULT_DEVICE_ID);

    await delay(interPacketDelayMs);
    const currentBytes = await this.requestBlock(
      transport,
      inputPort.id,
      outputPort.id,
      deviceId,
      V51_CURRENT_ADDR,
      V51_CURRENT_SIZE,
      4,
      timeoutMs,
      'Current Kit #',
    );
    const kitIndex = decodeNibbles4(
      currentBytes[0] ?? 0,
      currentBytes[1] ?? 0,
      currentBytes[2] ?? 0,
      currentBytes[3] ?? 0,
    );
    const kitNumber = kitIndex + 1;
    const kitBase = getV51KitBaseAddress(kitIndex);

    await delay(interPacketDelayMs);
    const nameBytes = await this.requestBlock(
      transport,
      inputPort.id,
      outputPort.id,
      deviceId,
      addRolandAddress(kitBase, V51_KIT_NAME_OFFSET),
      V51_KIT_NAME_SIZE,
      16,
      timeoutMs,
      'Kit Name',
    );
    const kitName = decodeAscii(nameBytes);

    await delay(interPacketDelayMs);
    const tempoBytes = await this.requestBlock(
      transport,
      inputPort.id,
      outputPort.id,
      deviceId,
      addRolandAddress(kitBase, V51_KIT_TEMPO_OFFSET),
      V51_KIT_TEMPO_SIZE,
      4,
      timeoutMs,
      'Kit Tempo',
    );
    const rawTempo = decodeNibbles4(
      tempoBytes[0] ?? 0,
      tempoBytes[1] ?? 0,
      tempoBytes[2] ?? 0,
      tempoBytes[3] ?? 0,
    );
    const kitTempoBpm = rawTempo >= 200 && rawTempo <= 2600 ? rawTempo / 10 : null;

    await delay(interPacketDelayMs);
    const kitMidiBytes = await this.requestBlock(
      transport,
      inputPort.id,
      outputPort.id,
      deviceId,
      addRolandAddress(kitBase, V51_KIT_MIDI_OFFSET),
      V51_KIT_MIDI_SIZE,
      V51_KIT_MIDI_BYTE_LENGTH,
      timeoutMs,
      'Kit MIDI Map',
    );
    const parsedMidi = parseV51KitMidiBlock(kitMidiBytes);
    const profile = buildV51KitProfile({
      kitNumber,
      kitName,
      kitTempoBpm,
      noteMap: parsedMidi.noteMap,
      identity,
    });

    return {
      profile,
      identity,
      kitNumber,
      kitName: profile.hardwareMeta?.kitName ?? kitName,
      kitTempoBpm,
    };
  }

  private queryIdentity(
    transport: MidiTransport,
    inputPortId: string,
    outputPortId: string,
    deviceId: number,
    timeoutMs: number,
  ): Promise<HardwareIdentity | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: HardwareIdentity | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve(result);
      };

      const unsub = transport.subscribeEvents((event) => {
        if (event.type !== 'sysex' || event.portId !== inputPortId) {
          return;
        }
        const parsed = parseUniversalIdentityReply(event.raw);
        if (parsed !== null) {
          finish(parsed);
        }
      });

      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);

      transport.send(outputPortId, buildUniversalIdentityRequest(deviceId));
    });
  }

  private requestBlock(
    transport: MidiTransport,
    inputPortId: string,
    outputPortId: string,
    deviceId: number,
    address: RolandAddress,
    size: RolandAddress,
    expectedLength: number,
    timeoutMs: number,
    label: string,
  ): Promise<Uint8Array> {
    const baseLinear = addressToLinear7Bit(address);
    const buffer = new Uint8Array(expectedLength);
    const filled = new Uint8Array(expectedLength);
    let filledCount = 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        unsub();
      };

      const unsub = transport.subscribeEvents((event) => {
        if (settled || event.type !== 'sysex' || event.portId !== inputPortId) {
          return;
        }
        const parsed = parseRolandDt1(event.raw, V51_MODEL_ID);
        if (!parsed || !parsed.checksumValid) {
          return;
        }

        const startOffset = addressToLinear7Bit(parsed.address) - baseLinear;
        if (startOffset < 0 || startOffset >= expectedLength) {
          return;
        }

        // Writing by address offset automatically deduplicates duplicate DT1 RX frames
        // and reassembles multi-packet DT1 replies.
        for (let i = 0; i < parsed.data.length; i += 1) {
          const destIdx = startOffset + i;
          if (destIdx >= expectedLength) {
            break;
          }
          buffer[destIdx] = parsed.data[i] ?? 0;
          if (filled[destIdx] === 0) {
            filled[destIdx] = 1;
            filledCount += 1;
          }
        }

        if (filledCount >= expectedLength) {
          settled = true;
          cleanup();
          resolve(buffer);
        }
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(v51TimeoutHelp(label));
      }, timeoutMs);

      const rq1 = buildRolandRq1({
        deviceId,
        modelId: V51_MODEL_ID,
        address: linear7BitToAddress(baseLinear),
        size,
      });
      transport.send(outputPortId, rq1);
    });
  }
}

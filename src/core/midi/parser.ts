import type { MidiEvent, MidiPortInfo, RawMidiFrame } from './types';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const PREFERRED_PORT_PATTERN = /v51|roland|td/i;

/** Maximum age (ms) for a CC#88 LSB prefix to pair with a subsequent Note-On. */
export const HI_RES_VELOCITY_MAX_AGE_MS = 15;

export function midiNoteName(note: number): string {
  const clamped = Math.max(0, Math.min(127, Math.floor(note)));
  const octave = Math.floor(clamped / 12) - 1;
  const pitch = NOTE_NAMES[clamped % 12] ?? 'C';
  return `${pitch}${octave}`;
}

export function combineVelocity14(velocity7: number, lsb7: number | null): number {
  const msb = Math.max(0, Math.min(127, velocity7));
  const lsb = lsb7 === null ? 0 : Math.max(0, Math.min(127, lsb7));
  return (msb << 7) | lsb;
}

export function formatHexBytes(data: Uint8Array): string {
  return Array.from(data, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

export function findPreferredDrumPort(ports: readonly MidiPortInfo[]): MidiPortInfo | null {
  return (
    ports.find(
      (port) =>
        port.state === 'connected' &&
        PREFERRED_PORT_PATTERN.test(`${port.name} ${port.manufacturer}`),
    ) ?? null
  );
}

interface PendingVelocityLsb {
  readonly value: number;
  readonly timestampMs: number;
}

export class MidiMessageParser {
  private readonly pendingLsb = new Map<string, PendingVelocityLsb>();
  private readonly latestHiHatCc4 = new Map<string, number>();

  reset(): void {
    this.pendingLsb.clear();
    this.latestHiHatCc4.clear();
  }

  getLatestHiHatCc4(portId: string, channel: number): number | null {
    return this.latestHiHatCc4.get(this.key(portId, channel)) ?? null;
  }

  parse(frame: RawMidiFrame): MidiEvent | null {
    const { data, portId, portName, timestampMs } = frame;
    const status = data[0];
    if (status === undefined) {
      return null;
    }

    const raw = data.slice();

    // System Real-Time & Common
    if (status === 0xf8) {
      return { type: 'clock-tick', portId, portName, timestampMs, raw };
    }
    if (status === 0xfa) {
      return { type: 'transport', portId, portName, timestampMs, action: 'start', raw };
    }
    if (status === 0xfb) {
      return { type: 'transport', portId, portName, timestampMs, action: 'continue', raw };
    }
    if (status === 0xfc) {
      return { type: 'transport', portId, portName, timestampMs, action: 'stop', raw };
    }
    if (status === 0xf0) {
      return { type: 'sysex', portId, portName, timestampMs, raw };
    }
    if (status === 0xfe) {
      // Active Sensing — silently drop.
      return null;
    }

    // Channel Voice messages
    if (status >= 0x80 && status < 0xf0) {
      const msgType = status & 0xf0;
      const channel = (status & 0x0f) + 1;
      const d1 = data[1] ?? 0;
      const d2 = data[2] ?? 0;
      const stateKey = this.key(portId, channel);

      if (msgType === 0x90) {
        if (d2 === 0) {
          // V51 MIDI Implementation v2.00 p. 3: Note-Off resets any pending CC#88 prefix.
          this.pendingLsb.delete(stateKey);
          return {
            type: 'note-off',
            portId,
            portName,
            timestampMs,
            channel,
            note: d1,
            velocity7: 0,
            raw,
          };
        }

        const pending = this.pendingLsb.get(stateKey);
        this.pendingLsb.delete(stateKey);
        const ageMs = pending === undefined ? Infinity : timestampMs - pending.timestampMs;
        const hasHiResVelocity =
          pending !== undefined && ageMs >= 0 && ageMs <= HI_RES_VELOCITY_MAX_AGE_MS;
        const lsb = hasHiResVelocity ? pending.value : null;

        return {
          type: 'note-hit',
          portId,
          portName,
          timestampMs,
          channel,
          note: d1,
          velocity7: d2,
          velocity14: combineVelocity14(d2, lsb),
          hasHiResVelocity,
          hiHatCc4: this.latestHiHatCc4.get(stateKey) ?? null,
          raw,
        };
      }

      if (msgType === 0x80) {
        // V51 MIDI Implementation v2.00 p. 3: Note-Off resets any pending CC#88 prefix.
        this.pendingLsb.delete(stateKey);
        return {
          type: 'note-off',
          portId,
          portName,
          timestampMs,
          channel,
          note: d1,
          velocity7: d2,
          raw,
        };
      }

      if (msgType === 0xb0) {
        if (d1 === 88) {
          this.pendingLsb.set(stateKey, { value: d2, timestampMs });
        } else if (d1 === 4) {
          this.latestHiHatCc4.set(stateKey, d2);
        }
        return {
          type: 'cc',
          portId,
          portName,
          timestampMs,
          channel,
          controller: d1,
          value: d2,
          raw,
        };
      }

      if (msgType === 0xa0) {
        return {
          type: 'poly-aftertouch',
          portId,
          portName,
          timestampMs,
          channel,
          note: d1,
          pressure: d2,
          raw,
        };
      }
    }

    return {
      type: 'other',
      portId,
      portName,
      timestampMs,
      status,
      raw,
    };
  }

  private key(portId: string, channel: number): string {
    return `${portId}:${channel}`;
  }
}

import { describe, expect, it } from 'vitest';
import {
  MidiMessageParser,
  combineVelocity14,
  findPreferredDrumPort,
  formatHexBytes,
  midiNoteName,
} from './parser';
import type { MidiPortInfo } from './types';

function frame(bytes: readonly number[], timestampMs = 1000, portId = 'v51-in') {
  return {
    portId,
    portName: 'V51',
    timestampMs,
    data: new Uint8Array(bytes),
  };
}

describe('midi helpers', () => {
  it('formats MIDI note names using Roland convention (middle C = C4 = 60)', () => {
    expect(midiNoteName(0)).toBe('C-1');
    expect(midiNoteName(36)).toBe('C2');
    expect(midiNoteName(38)).toBe('D2');
    expect(midiNoteName(44)).toBe('G#2');
    expect(midiNoteName(46)).toBe('A#2');
    expect(midiNoteName(60)).toBe('C4');
    expect(midiNoteName(127)).toBe('G9');
  });

  it('combines 7-bit MSB and optional 7-bit LSB into 14-bit velocity', () => {
    expect(combineVelocity14(100, null)).toBe(100 << 7);
    expect(combineVelocity14(100, 40)).toBe((100 << 7) | 40);
    expect(combineVelocity14(127, 127)).toBe(16383);
  });

  it('formats hex bytes cleanly', () => {
    expect(formatHexBytes(new Uint8Array([0x99, 0x26, 0x0a]))).toBe('99 26 0A');
  });

  it('selects connected Roland / V51 / TD ports as preferred', () => {
    const ports: MidiPortInfo[] = [
      {
        id: '1',
        name: 'Scarlett 16i16',
        manufacturer: 'Focusrite',
        state: 'connected',
        type: 'input',
      },
      { id: '2', name: 'V51', manufacturer: 'Roland', state: 'disconnected', type: 'input' },
      { id: '3', name: 'V51', manufacturer: 'Roland', state: 'connected', type: 'input' },
    ];
    expect(findPreferredDrumPort(ports)?.id).toBe('3');
  });
});

describe('MidiMessageParser (recorded Roland V51 sequences)', () => {
  it('decodes Kick Note-On on Ch10', () => {
    const parser = new MidiMessageParser();
    const ev = parser.parse(frame([0x99, 36, 60], 100));
    expect(ev).toMatchObject({
      type: 'note-hit',
      channel: 10,
      note: 36,
      velocity7: 60,
      velocity14: 60 << 7,
      hasHiResVelocity: false,
      hiHatCc4: null,
    });
  });

  it('pairs preceding CC#88 LSB with Snare Note-On within 15 ms', () => {
    const parser = new MidiMessageParser();
    const ccEv = parser.parse(frame([0xb9, 88, 40], 1000.0));
    expect(ccEv?.type).toBe('cc');

    const hitEv = parser.parse(frame([0x99, 38, 100], 1000.5));
    expect(hitEv).toMatchObject({
      type: 'note-hit',
      channel: 10,
      note: 38,
      velocity7: 100,
      velocity14: (100 << 7) | 40,
      hasHiResVelocity: true,
    });

    // Pending CC#88 is consumed and must not leak into the next hit.
    const nextHit = parser.parse(frame([0x99, 38, 80], 1002.0));
    expect(nextHit).toMatchObject({
      type: 'note-hit',
      velocity7: 80,
      velocity14: 80 << 7,
      hasHiResVelocity: false,
    });
  });

  it('ignores stale CC#88 prefixes older than 15 ms', () => {
    const parser = new MidiMessageParser();
    parser.parse(frame([0xb9, 88, 99], 1000));
    const hitEv = parser.parse(frame([0x99, 38, 90], 1016));
    expect(hitEv).toMatchObject({
      type: 'note-hit',
      velocity7: 90,
      velocity14: 90 << 7,
      hasHiResVelocity: false,
    });
  });

  it('tracks latest CC#4 hi-hat pedal value and attaches it to subsequent hits', () => {
    const parser = new MidiMessageParser();
    parser.parse(frame([0xb9, 4, 85], 500));
    const hhEdge = parser.parse(frame([0x99, 26, 70], 550));
    expect(hhEdge).toMatchObject({
      type: 'note-hit',
      note: 26,
      hiHatCc4: 85,
    });
    const hhBow = parser.parse(frame([0x99, 46, 61], 700));
    expect(hhBow).toMatchObject({
      type: 'note-hit',
      note: 46,
      hiHatCc4: 85,
    });
  });

  it('emits Poly Aftertouch separately and never as note-hit', () => {
    const parser = new MidiMessageParser();
    const ev = parser.parse(frame([0xa9, 51, 0], 200));
    expect(ev).toMatchObject({
      type: 'poly-aftertouch',
      channel: 10,
      note: 51,
      pressure: 0,
    });
  });

  it('treats Note-On with velocity 0 as note-off', () => {
    const parser = new MidiMessageParser();
    const ev = parser.parse(frame([0x99, 38, 0], 300));
    expect(ev).toMatchObject({
      type: 'note-off',
      channel: 10,
      note: 38,
      velocity7: 0,
    });
  });

  it('resets pending CC#88 when followed by Note-Off (0x8n or 0x9n vel=0)', () => {
    const parser = new MidiMessageParser();
    parser.parse(frame([0xb9, 88, 77], 1000));
    const off1 = parser.parse(frame([0x89, 38, 64], 1001));
    expect(off1?.type).toBe('note-off');
    const hit1 = parser.parse(frame([0x99, 38, 95], 1002));
    expect(hit1).toMatchObject({
      type: 'note-hit',
      velocity7: 95,
      velocity14: 95 << 7,
      hasHiResVelocity: false,
    });

    parser.parse(frame([0xb9, 88, 88], 1010));
    const off2 = parser.parse(frame([0x99, 38, 0], 1011));
    expect(off2?.type).toBe('note-off');
    const hit2 = parser.parse(frame([0x99, 38, 96], 1012));
    expect(hit2).toMatchObject({
      type: 'note-hit',
      velocity7: 96,
      velocity14: 96 << 7,
      hasHiResVelocity: false,
    });
  });

  it('decodes SysEx frames (0xF0 ... 0xF7) as sysex events', () => {
    const parser = new MidiMessageParser();
    const bytes = [0xf0, 0x7e, 0x10, 0x06, 0x02, 0x41, 0xf7];
    const ev = parser.parse(frame(bytes, 420));
    expect(ev).toMatchObject({
      type: 'sysex',
      portId: 'v51-in',
      portName: 'V51',
      timestampMs: 420,
    });
    if (ev?.type === 'sysex') {
      expect(Array.from(ev.raw)).toEqual(bytes);
    }
  });

  it('decodes clock/transport messages and drops Active Sensing (0xFE)', () => {
    const parser = new MidiMessageParser();
    expect(parser.parse(frame([0xf8], 10))?.type).toBe('clock-tick');
    expect(parser.parse(frame([0xfa], 20))).toMatchObject({ type: 'transport', action: 'start' });
    expect(parser.parse(frame([0xfb], 30))).toMatchObject({
      type: 'transport',
      action: 'continue',
    });
    expect(parser.parse(frame([0xfc], 40))).toMatchObject({ type: 'transport', action: 'stop' });
    expect(parser.parse(frame([0xfe], 50))).toBeNull();
  });
});

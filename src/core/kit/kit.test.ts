import { describe, expect, it, vi } from 'vitest';
import type { MidiEvent } from '../midi';
import { MidiLearnController } from './midiLearn';
import {
  BUILTIN_KIT_PROFILES,
  GENERAL_MIDI_DRUMS_PROFILE,
  ROLAND_V51_TD516_PROFILE,
  getInstrumentGroup,
} from './presets';
import { findNotesForArticulation, isGroupIncluded, resolveKitNote } from './resolver';

describe('kit presets', () => {
  it('ships both Roland V51 TD516 and General MIDI built-in presets', () => {
    expect(BUILTIN_KIT_PROFILES.map((p) => p.id)).toEqual([
      'roland-v51-td516',
      'general-midi-drums',
    ]);
  });

  it('maps observed TD516/V51 notes and excludes hi-hat foot chick by default', () => {
    const kick = resolveKitNote(ROLAND_V51_TD516_PROFILE, 36);
    expect(kick.articulation.label).toBe('Kick');
    expect(kick.group.id).toBe('kick');
    expect(kick.isIncluded).toBe(true);
    expect(kick.isMapped).toBe(true);

    const snareHead = resolveKitNote(ROLAND_V51_TD516_PROFILE, 38);
    expect(snareHead.group.id).toBe('snare');

    const snareRim = resolveKitNote(ROLAND_V51_TD516_PROFILE, 40);
    expect(snareRim.group.id).toBe('snare');

    const hhEdge = resolveKitNote(ROLAND_V51_TD516_PROFILE, 26);
    expect(hhEdge.group.id).toBe('hihat-stick');
    expect(hhEdge.isIncluded).toBe(true);

    const hhFoot = resolveKitNote(ROLAND_V51_TD516_PROFILE, 44);
    expect(hhFoot.group.id).toBe('hihat-foot');
    expect(hhFoot.isIncluded).toBe(false);

    const rideBell = resolveKitNote(ROLAND_V51_TD516_PROFILE, 53);
    expect(rideBell.group.id).toBe('cymbals');
  });

  it('supports General MIDI drum mapping with pedal hi-hat excluded by default', () => {
    expect(resolveKitNote(GENERAL_MIDI_DRUMS_PROFILE, 35).group.id).toBe('kick');
    expect(resolveKitNote(GENERAL_MIDI_DRUMS_PROFILE, 38).group.id).toBe('snare');
    expect(resolveKitNote(GENERAL_MIDI_DRUMS_PROFILE, 42).group.id).toBe('hihat-stick');
    expect(resolveKitNote(GENERAL_MIDI_DRUMS_PROFILE, 44).isIncluded).toBe(false);
    expect(resolveKitNote(GENERAL_MIDI_DRUMS_PROFILE, 56).group.id).toBe('other');
  });
});

describe('resolver overrides and unmapped fallback', () => {
  it('prefers custom note overrides and group inclusion toggles', () => {
    const overrides = {
      60: {
        id: 'aux-snare',
        label: 'Side Snare',
        groupId: 'snare' as const,
        defaultIncluded: true,
      },
    };
    const resolved = resolveKitNote(ROLAND_V51_TD516_PROFILE, 60, overrides);
    expect(resolved.isOverride).toBe(true);
    expect(resolved.isMapped).toBe(true);
    expect(resolved.articulation.label).toBe('Side Snare');
    expect(resolved.group.id).toBe('snare');

    expect(isGroupIncluded('hihat-foot')).toBe(false);
    expect(isGroupIncluded('hihat-foot', { 'hihat-foot': true })).toBe(true);

    const footEnabled = resolveKitNote(ROLAND_V51_TD516_PROFILE, 44, undefined, {
      'hihat-foot': true,
    });
    expect(footEnabled.isIncluded).toBe(true);
  });

  it('synthesizes a fallback articulation for unmapped notes', () => {
    const unmapped = resolveKitNote(ROLAND_V51_TD516_PROFILE, 99);
    expect(unmapped.isMapped).toBe(false);
    expect(unmapped.isOverride).toBe(false);
    expect(unmapped.group).toEqual(getInstrumentGroup('other'));
    expect(unmapped.articulation.label).toBe('Note 99');
  });

  it('finds all notes bound to an articulation across profile and overrides', () => {
    const overrides = {
      62: {
        id: 'snare-head',
        label: 'Snare Head',
        groupId: 'snare' as const,
        defaultIncluded: true,
      },
    };
    expect(findNotesForArticulation(ROLAND_V51_TD516_PROFILE, 'snare-head', overrides)).toEqual([
      38, 62,
    ]);
  });
});

describe('MidiLearnController', () => {
  it('captures only note-hit events and ignores poly-aftertouch, cc, note-off, clock, and sysex', () => {
    const learn = new MidiLearnController();
    const onChange = vi.fn();
    learn.subscribe(onChange);

    const target = {
      id: 'tom1-head',
      label: 'Tom 1 Head',
      groupId: 'toms' as const,
      defaultIncluded: true,
    };

    learn.startLearning(target);
    expect(learn.isLearning()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);

    const ignoredEvents: MidiEvent[] = [
      {
        type: 'poly-aftertouch',
        portId: 'v51',
        portName: 'V51',
        timestampMs: 10,
        channel: 10,
        note: 51,
        pressure: 127,
        raw: new Uint8Array([0xa9, 51, 127]),
      },
      {
        type: 'cc',
        portId: 'v51',
        portName: 'V51',
        timestampMs: 11,
        channel: 10,
        controller: 4,
        value: 80,
        raw: new Uint8Array([0xb9, 4, 80]),
      },
      {
        type: 'note-off',
        portId: 'v51',
        portName: 'V51',
        timestampMs: 12,
        channel: 10,
        note: 48,
        velocity7: 64,
        raw: new Uint8Array([0x89, 48, 64]),
      },
      {
        type: 'clock-tick',
        portId: 'v51',
        portName: 'V51',
        timestampMs: 13,
        raw: new Uint8Array([0xf8]),
      },
      {
        type: 'sysex',
        portId: 'v51',
        portName: 'V51',
        timestampMs: 14,
        raw: new Uint8Array([0xf0, 0x7e, 0x10, 0xf7]),
      },
    ];

    for (const ev of ignoredEvents) {
      expect(learn.handleEvent(ev)).toBeNull();
      expect(learn.isLearning()).toBe(true);
    }

    const hit: MidiEvent = {
      type: 'note-hit',
      portId: 'v51',
      portName: 'V51',
      timestampMs: 15,
      channel: 10,
      note: 48,
      velocity7: 100,
      velocity14: 100 << 7,
      hasHiResVelocity: false,
      hiHatCc4: null,
      raw: new Uint8Array([0x99, 48, 100]),
    };

    const capture = learn.handleEvent(hit);
    expect(capture).toEqual({ note: 48, channel: 10, articulation: target });
    expect(learn.isLearning()).toBe(false);
    expect(learn.getTarget()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

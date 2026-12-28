import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompositeMidiTransport } from './compositeMidiTransport';
import { MockMidiTransport } from './mockMidiTransport';
import {
  SIMULATED_MIDI_PORT_ID,
  TakeReplayMidiTransport,
  type MidiReplaySequence,
} from './takeReplayTransport';
import type { MidiEvent, MidiPortInfo } from './types';

function makeSequence(): MidiReplaySequence {
  return {
    id: 'seq-1',
    title: 'Test Groove',
    beatsPerBar: 4,
    hits: [
      {
        beatPosition: 0.02,
        bpmAtHit: 120,
        timestampMs: 1000,
        note: 36,
        velocity7: 90,
        velocity14: 90 << 7,
        hiHatCc4: 84,
      },
      {
        beatPosition: 1.0,
        bpmAtHit: 120,
        timestampMs: 1490,
        note: 26,
        velocity7: 75,
        velocity14: (75 << 7) | 42,
        hiHatCc4: 84, // duplicate CC#4 should be skipped
      },
      {
        beatPosition: 1.5,
        bpmAtHit: 120,
        timestampMs: 1740,
        note: 38,
        velocity7: 108,
        velocity14: (108 << 7) | 12,
        hiHatCc4: 88,
      },
    ],
  };
}

describe('TakeReplayMidiTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('plays standalone wall-clock sequences with CC#4 dedupe and CC#88 14-bit pairing', async () => {
    const transport = new TakeReplayMidiTransport();
    await transport.connect();
    expect(transport.getState()).toBe('connected');
    expect(transport.getInputs()).toHaveLength(1);

    const events: MidiEvent[] = [];
    transport.subscribeEvents((ev) => events.push(ev));

    const onComplete = vi.fn();
    transport.start(makeSequence(), { onComplete, standaloneTailMs: 300 });
    expect(transport.getReplayStatus().isPlaying).toBe(true);

    // Advance through all 3 hits (0ms, 490ms, 740ms) plus 300ms tail.
    vi.advanceTimersByTime(1200);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(transport.getReplayStatus().isPlaying).toBe(false);

    // Expected: CC#4(84), NoteOn(36), CC#88(42), NoteOn(26), CC#4(88), CC#88(12), NoteOn(38)
    expect(events.map((e) => e.type)).toEqual([
      'cc',
      'note-hit',
      'cc',
      'note-hit',
      'cc',
      'cc',
      'note-hit',
    ]);

    const hit0 = events[1];
    const hit1 = events[3];
    const hit2 = events[6];
    expect(hit0).toMatchObject({
      type: 'note-hit',
      channel: 10,
      note: 36,
      velocity7: 90,
      velocity14: 90 << 7,
      hasHiResVelocity: false,
      hiHatCc4: 84,
    });
    expect(hit1).toMatchObject({
      type: 'note-hit',
      channel: 10,
      note: 26,
      velocity7: 75,
      velocity14: (75 << 7) | 42,
      hasHiResVelocity: true,
      hiHatCc4: 84,
    });
    expect(hit2).toMatchObject({
      type: 'note-hit',
      channel: 10,
      note: 38,
      velocity7: 108,
      velocity14: (108 << 7) | 12,
      hasHiResVelocity: true,
      hiHatCc4: 88,
    });
  });

  it('respects portVisibility while-playing and setEnabledInputIds filtering', () => {
    const transport = new TakeReplayMidiTransport({ portVisibility: 'while-playing' });
    expect(transport.getState()).toBe('idle');
    expect(transport.getInputs()).toEqual([]);

    const events: MidiEvent[] = [];
    transport.subscribeEvents((ev) => events.push(ev));

    transport.setEnabledInputIds(new Set(['other-port']));
    transport.start(makeSequence());
    expect(transport.getState()).toBe('connected');
    expect(transport.getInputs()[0]?.id).toBe(SIMULATED_MIDI_PORT_ID);

    vi.advanceTimersByTime(100);
    expect(events).toHaveLength(0);

    transport.stop();
    expect(transport.getState()).toBe('idle');
    expect(transport.getInputs()).toEqual([]);
  });

  it('cancels pending timers immediately on stop()', () => {
    const transport = new TakeReplayMidiTransport();
    const events: MidiEvent[] = [];
    transport.subscribeEvents((ev) => events.push(ev));

    const onComplete = vi.fn();
    transport.start(makeSequence(), { onComplete });

    // Emit first hit at t=0, stop before second hit at t=490.
    vi.advanceTimersByTime(10);
    const hitsAfterStart = events.filter((e) => e.type === 'note-hit').length;
    expect(hitsAfterStart).toBe(1);

    transport.stop();
    vi.advanceTimersByTime(2000);
    expect(events.filter((e) => e.type === 'note-hit')).toHaveLength(1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('supports clock-anchored replay with leading bar trimming, count-in wait, and exact timestamps', () => {
    const beatDurationMs = 500; // 120 BPM
    let nowMs = 0;
    const startMs = 0;
    const countInBeats = 4;

    const getBeat = (perfMs: number) => ({
      isRunning: true,
      beatPosition: (perfMs - startMs) / beatDurationMs - countInBeats,
      beatDurationMs,
    });

    const transport = new TakeReplayMidiTransport({
      timers: {
        now: () => nowMs,
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    });

    const events: MidiEvent[] = [];
    transport.subscribeEvents((ev) => events.push(ev));
    const onComplete = vi.fn();

    const seq: MidiReplaySequence = {
      id: 'shifted',
      title: 'Shifted',
      beatsPerBar: 4,
      hits: [
        {
          beatPosition: 17.407, // trims 16 beats -> 1.407
          bpmAtHit: 120,
          timestampMs: 50000,
          note: 36,
          velocity7: 80,
          velocity14: 80 << 7,
          hiHatCc4: null,
        },
        {
          beatPosition: 18.0, // trims 16 beats -> 2.0
          bpmAtHit: 120,
          timestampMs: 50300,
          note: 38,
          velocity7: 100,
          velocity14: 100 << 7,
          hiHatCc4: null,
        },
      ],
    };

    transport.start(seq, {
      clockAnchor: getBeat,
      trimLeadingEmptyBars: true,
      tailBeats: 0.5,
      onComplete,
    });

    const step = (ms: number) => {
      for (let i = 0; i < ms; i += 10) {
        nowMs += 10;
        vi.advanceTimersByTime(10);
      }
    };

    // During count-in (0..2000 ms), no hits should fire.
    step(1900);
    expect(events).toHaveLength(0);

    // Run through bar 1 (2000..4500 ms) so both hits and bar tail complete.
    step(2600);
    const noteHits = events.filter((e) => e.type === 'note-hit');
    expect(noteHits).toHaveLength(2);
    expect(onComplete).toHaveBeenCalledTimes(1);

    const h0Beat = getBeat(noteHits[0]!.timestampMs).beatPosition;
    const h1Beat = getBeat(noteHits[1]!.timestampMs).beatPosition;
    expect(Math.abs(h0Beat - 1.407)).toBeLessThan(0.001);
    expect(Math.abs(h1Beat - 2.0)).toBeLessThan(0.001);
  });

  it('adapts scheduling when clock beatDurationMs changes mid-playback', () => {
    let nowMs = 0;
    let currentBeat = 0;
    let beatDurationMs = 500; // 120 BPM

    const transport = new TakeReplayMidiTransport({
      timers: {
        now: () => nowMs,
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    });

    const hits: MidiEvent[] = [];
    transport.subscribeEvents((ev) => {
      if (ev.type === 'note-hit') hits.push(ev);
    });

    transport.start(
      {
        id: 'tempo-change',
        title: 'Tempo Change',
        beatsPerBar: 4,
        hits: [
          {
            beatPosition: 0.5,
            bpmAtHit: 120,
            timestampMs: 0,
            note: 36,
            velocity7: 90,
            velocity14: 90 << 7,
            hiHatCc4: null,
          },
          {
            beatPosition: 2.0,
            bpmAtHit: 120,
            timestampMs: 750,
            note: 38,
            velocity7: 90,
            velocity14: 90 << 7,
            hiHatCc4: null,
          },
        ],
      },
      {
        clockAnchor: () => ({
          isRunning: true,
          beatPosition: currentBeat,
          beatDurationMs,
        }),
      },
    );

    const step = (ms: number) => {
      for (let i = 0; i < ms; i += 10) {
        nowMs += 10;
        currentBeat += 10 / beatDurationMs;
        vi.advanceTimersByTime(10);
      }
    };

    step(400); // passes beat 0.5 at 250ms
    expect(hits).toHaveLength(1);

    // Slow tempo down to 60 BPM (1000ms/beat) before beat 2.0 is inside lookahead.
    beatDurationMs = 1000;
    step(1500);
    expect(hits).toHaveLength(2);
    // At 60 BPM, remaining 1.2 beats takes ~1200ms after t=400 -> ~1600ms
    expect(hits[1]!.timestampMs).toBeGreaterThan(1500);
    transport.stop();
  });
});

describe('CompositeMidiTransport', () => {
  it('merges ports/events, elevates state when secondary connects, and routes send()', async () => {
    const primaryIn: MidiPortInfo = {
      id: 'v51-in',
      name: 'V51',
      manufacturer: 'Roland',
      state: 'connected',
      type: 'input',
    };
    const primaryOut: MidiPortInfo = {
      id: 'v51-out',
      name: 'V51',
      manufacturer: 'Roland',
      state: 'connected',
      type: 'output',
    };
    const primary = new MockMidiTransport([primaryIn], [primaryOut]);
    const secondary = new TakeReplayMidiTransport({ portVisibility: 'while-playing' });
    const composite = new CompositeMidiTransport(primary, [secondary]);

    const events: MidiEvent[] = [];
    composite.subscribeEvents((ev) => events.push(ev));

    await composite.connect();
    expect(composite.getState()).toBe('connected');
    expect(composite.getInputs().map((p) => p.id)).toEqual(['v51-in']);

    // Simulate primary disconnecting/error while secondary is active.
    primary.disconnect();
    expect(composite.getState()).toBe('idle');

    vi.useFakeTimers();
    secondary.start(makeSequence());
    expect(composite.getState()).toBe('connected');
    expect(composite.getError()).toBeNull();
    expect(composite.getInputs().map((p) => p.id)).toContain(SIMULATED_MIDI_PORT_ID);

    secondary.stop();
    vi.useRealTimers();
    expect(composite.getState()).toBe('idle');
    expect(composite.getInputs().map((p) => p.id)).not.toContain(SIMULATED_MIDI_PORT_ID);

    composite.send('v51-out', [0xfa], 123);
    expect(primary.getSentMessages()).toEqual([
      { outputId: 'v51-out', bytes: [0xfa], timestampMs: 123 },
    ]);

    composite.dispose();
  });
});

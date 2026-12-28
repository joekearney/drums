import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockMidiTransport, type MidiPortInfo } from '../midi';
import { MIDI_CLOCK_PPQN, MidiClockOut } from './midiClockOut';

const OTHER_OUT: MidiPortInfo = {
  id: 'other-out',
  name: 'USB MIDI Interface',
  manufacturer: 'Generic',
  state: 'connected',
  type: 'output',
};

const V51_OUT: MidiPortInfo = {
  id: 'v51-out',
  name: 'V51',
  manufacturer: 'Roland',
  state: 'connected',
  type: 'output',
};

describe('MidiClockOut', () => {
  let fakeNowMs = 1000;

  beforeEach(() => {
    fakeNowMs = 1000;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function advanceClock(ms: number) {
    fakeNowMs += ms;
    vi.advanceTimersByTime(ms);
  }

  it('transmits 0xFA, 24 PPQN 0xF8 ticks without drift, emits BeatEvents, and sends 0xFC on stop', () => {
    const transport = new MockMidiTransport([], [OTHER_OUT, V51_OUT]);
    const clock = new MidiClockOut({
      transport,
      bpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      now: () => fakeNowMs,
      lookaheadIntervalMs: 20,
      scheduleAheadMs: 80,
      startLeadMs: 40,
    });

    const beatEvents: Array<{ beatIndex: number; barIndex: number; beatInBar: number }> = [];
    clock.onBeat((ev) => {
      beatEvents.push({ beatIndex: ev.beatIndex, barIndex: ev.barIndex, beatInBar: ev.beatInBar });
    });

    expect(clock.getState().resolvedMidiOutputName).toBe('V51');
    clock.start();
    expect(clock.getState().isRunning).toBe(true);

    // Advance 2500 ms (~5 beats at 120 BPM = 500 ms/beat).
    for (let i = 0; i < 125; i += 1) {
      advanceClock(20);
    }

    clock.stop();
    expect(clock.getState().isRunning).toBe(false);

    const sent = transport.getSentMessages();
    expect(sent.length).toBeGreaterThan(MIDI_CLOCK_PPQN * 4);
    expect(sent[0]).toMatchObject({ outputId: 'v51-out', bytes: [0xfa], timestampMs: 1040 });

    const clockTicks = sent.filter((m) => m.bytes[0] === 0xf8);
    expect(clockTicks[0]?.timestampMs).toBeCloseTo(1040, 6);

    const expectedIntervalMs = 60000 / (120 * MIDI_CLOCK_PPQN); // 20.8333... ms
    for (let i = 0; i < clockTicks.length; i += 1) {
      expect(clockTicks[i]?.timestampMs).toBeCloseTo(1040 + i * expectedIntervalMs, 6);
      expect(clockTicks[i]?.outputId).toBe('v51-out');
    }

    const stopMsg = sent[sent.length - 1];
    expect(stopMsg?.bytes).toEqual([0xfc]);
    expect(stopMsg?.outputId).toBe('v51-out');

    // Verify beat snapshot accuracy against exact scheduled timestamps.
    expect(clock.getBeatAtTimestamp(1040).beatPosition).toBeCloseTo(0, 6);
    expect(clock.getBeatAtTimestamp(1540).beatPosition).toBeCloseTo(1, 6);
    expect(clock.getBeatAtTimestamp(3040)).toMatchObject({
      barIndex: 1,
      beatInBar: 1,
    });
    expect(beatEvents.slice(0, 5)).toEqual([
      { beatIndex: 0, barIndex: 0, beatInBar: 1 },
      { beatIndex: 1, barIndex: 0, beatInBar: 2 },
      { beatIndex: 2, barIndex: 0, beatInBar: 3 },
      { beatIndex: 3, barIndex: 0, beatInBar: 4 },
      { beatIndex: 4, barIndex: 1, beatInBar: 1 },
    ]);

    clock.dispose();
  });

  it('preserves exact beat phase across mid-session BPM changes', () => {
    const transport = new MockMidiTransport([], [V51_OUT]);
    const clock = new MidiClockOut({
      transport,
      bpm: 120,
      now: () => fakeNowMs,
      lookaheadIntervalMs: 20,
      scheduleAheadMs: 80,
      startLeadMs: 40,
    });

    const bpmListener = vi.fn();
    clock.onBpmChange(bpmListener);

    clock.start();
    // Advance 1000 ms (2 beats at 120 BPM).
    for (let i = 0; i < 50; i += 1) {
      advanceClock(20);
    }

    const beforeTicks = transport.getSentMessages().filter((m) => m.bytes[0] === 0xf8);
    const changeIndex = beforeTicks.length;
    const expectedChangeTs = 1040 + (changeIndex * 60000) / (120 * MIDI_CLOCK_PPQN);

    clock.setBpm(150);
    expect(bpmListener).toHaveBeenCalledWith(150);

    // Advance another 1000 ms at 150 BPM.
    for (let i = 0; i < 50; i += 1) {
      advanceClock(20);
    }

    clock.stop();
    const allTicks = transport.getSentMessages().filter((m) => m.bytes[0] === 0xf8);
    const interval120 = 60000 / (120 * MIDI_CLOCK_PPQN);
    const interval150 = 60000 / (150 * MIDI_CLOCK_PPQN);

    // Check ticks right before, at, and after the BPM change boundary.
    expect(allTicks[changeIndex - 1]?.timestampMs).toBeCloseTo(
      1040 + (changeIndex - 1) * interval120,
      6,
    );
    expect(allTicks[changeIndex]?.timestampMs).toBeCloseTo(expectedChangeTs, 6);
    expect(allTicks[changeIndex + 1]?.timestampMs).toBeCloseTo(expectedChangeTs + interval150, 6);
    expect(allTicks[changeIndex + 24]?.timestampMs).toBeCloseTo(expectedChangeTs + 400, 6);

    // Timeline hit quantization stays continuous and accurate across segments.
    const beatBefore = clock.getBeatAtTimestamp(1540);
    expect(beatBefore.bpm).toBe(120);
    expect(beatBefore.beatPosition).toBeCloseTo(1, 6);

    const beatAtChange = clock.getBeatAtTimestamp(expectedChangeTs);
    expect(beatAtChange.beatPosition).toBeCloseTo(changeIndex / MIDI_CLOCK_PPQN, 6);

    const beatAfter = clock.getBeatAtTimestamp(expectedChangeTs + 400);
    expect(beatAfter.bpm).toBe(150);
    expect(beatAfter.beatPosition).toBeCloseTo(changeIndex / MIDI_CLOCK_PPQN + 1, 6);

    clock.dispose();
  });

  it('supports explicit port selection, manual offset, and throws when no output is connected', () => {
    const transport = new MockMidiTransport([], []);
    const clock = new MidiClockOut({
      transport,
      bpm: 120,
      now: () => fakeNowMs,
    });

    expect(clock.getState().resolvedMidiOutputName).toBeNull();
    expect(() => clock.start()).toThrow(/No connected MIDI output port/i);

    transport.setPorts([], [OTHER_OUT, V51_OUT]);
    expect(clock.getState().resolvedMidiOutputName).toBe('V51');

    clock.setMidiOutputId('other-out');
    expect(clock.getState().resolvedMidiOutputName).toBe('USB MIDI Interface');

    clock.setManualOffsetMs(15);
    clock.start();
    const sent = transport.getSentMessages();
    expect(sent[0]?.outputId).toBe('other-out');
    expect(clock.getBeatAtTimestamp(1055).beatPosition).toBeCloseTo(0, 6);

    clock.stop();
    clock.dispose();
  });
});

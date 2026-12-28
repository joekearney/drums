import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockMidiTransport, type MidiPortInfo } from '../midi';
import { MidiClockIn } from './midiClockIn';
import { MIDI_CLOCK_PPQN, MidiClockOut } from './midiClockOut';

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

// Deterministic pseudo-jitter approximating V51 measured stdDev (~0.49 ms).
const V51_JITTER_OFFSETS_MS: readonly number[] = [
  0.0, 0.35, -0.45, 0.6, -0.25, 0.15, -0.55, 0.4, 0.7, -0.35, -0.1, 0.5, -0.65, 0.25, -0.3, 0.45,
];

function jitterAt(tickIndex: number): number {
  return V51_JITTER_OFFSETS_MS[tickIndex % V51_JITTER_OFFSETS_MS.length] ?? 0;
}

describe('MidiClockIn', () => {
  let fakeNowMs = 1000;

  beforeEach(() => {
    fakeNowMs = 1000;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports live BPM only on free-running 0xF8 without 0xFA and never starts beat phase', () => {
    const transport = new MockMidiTransport([V51_IN], []);
    const clock = new MidiClockIn({
      transport,
      bpm: 120,
      now: () => fakeNowMs,
      timeoutMs: 500,
    });

    const beatListener = vi.fn();
    const bpmListener = vi.fn();
    clock.onBeat(beatListener);
    clock.onBpmChange(bpmListener);

    const targetBpm = 120.72;
    const tickIntervalMs = 60000 / (targetBpm * MIDI_CLOCK_PPQN);

    for (let i = 0; i < 96; i += 1) {
      const ts = 1000 + i * tickIntervalMs + jitterAt(i);
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }

    const state = clock.getState();
    expect(state.externalSyncStatus).toBe('free-running');
    expect(state.isRunning).toBe(false);
    expect(state.detectedBpm).not.toBeNull();
    expect(Math.abs((state.detectedBpm ?? 0) - targetBpm)).toBeLessThan(0.35);
    expect(beatListener).not.toHaveBeenCalled();
    expect(bpmListener).toHaveBeenCalled();
    expect(clock.getBeatAtTimestamp(1500).isRunning).toBe(false);

    // Timeout reverts cleanly to idle and clears detectedBpm.
    vi.advanceTimersByTime(600);
    expect(clock.getState().externalSyncStatus).toBe('idle');
    expect(clock.getState().detectedBpm).toBeNull();
    expect(clock.getState().isRunning).toBe(false);

    clock.dispose();
  });

  it('locks beat phase on 0xFA + 24 PPQN 0xF8 and stops cleanly on 0xFC', () => {
    const transport = new MockMidiTransport([V51_IN], []);
    const clock = new MidiClockIn({
      transport,
      timeSignature: { numerator: 4, denominator: 4 },
      now: () => fakeNowMs,
    });

    const beats: Array<{ beatIndex: number; barIndex: number; beatInBar: number }> = [];
    clock.onBeat((ev) => {
      beats.push({ beatIndex: ev.beatIndex, barIndex: ev.barIndex, beatInBar: ev.beatInBar });
    });

    const tickIntervalMs = 60000 / (120 * MIDI_CLOCK_PPQN);
    transport.emitRaw(V51_IN.id, [0xfa], 1000);
    // 0xFA alone must NOT lock before the first 0xF8 tick arrives.
    expect(clock.getState().isRunning).toBe(false);

    for (let i = 0; i <= MIDI_CLOCK_PPQN * 4; i += 1) {
      const ts = 1000 + i * tickIntervalMs;
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }

    expect(clock.getState().externalSyncStatus).toBe('locked');
    expect(clock.getState().isRunning).toBe(true);
    expect(clock.getState().detectedBpm).toBeCloseTo(120, 1);
    expect(beats).toEqual([
      { beatIndex: 0, barIndex: 0, beatInBar: 1 },
      { beatIndex: 1, barIndex: 0, beatInBar: 2 },
      { beatIndex: 2, barIndex: 0, beatInBar: 3 },
      { beatIndex: 3, barIndex: 0, beatInBar: 4 },
      { beatIndex: 4, barIndex: 1, beatInBar: 1 },
    ]);

    expect(clock.getBeatAtTimestamp(1000).beatPosition).toBeCloseTo(0, 3);
    expect(clock.getBeatAtTimestamp(1500).beatPosition).toBeCloseTo(1, 3);
    expect(clock.getBeatAtTimestamp(3000)).toMatchObject({
      isRunning: true,
      barIndex: 1,
      beatInBar: 1,
    });

    // Continue (0xFB) is strictly ignored when idle after stop.
    transport.emitRaw(V51_IN.id, [0xfc], 3050);
    expect(clock.getState().isRunning).toBe(false);
    expect(clock.getState().externalSyncStatus).toBe('idle');
    expect(clock.getBeatAtTimestamp(3050).isRunning).toBe(false);

    transport.emitRaw(V51_IN.id, [0xfb], 3100);
    transport.emitRaw(V51_IN.id, [0xf8], 3120);
    expect(clock.getState().isRunning).toBe(false);
    expect(clock.getState().externalSyncStatus).toBe('free-running');

    clock.dispose();
  });

  it('tracks V51-like jittered 120.72 BPM over 8 beats without cumulative drift', () => {
    const transport = new MockMidiTransport([V51_IN], []);
    const clock = new MidiClockIn({
      transport,
      bpm: 100, // Deliberately wrong cold-start BPM
      now: () => fakeNowMs,
    });

    const targetBpm = 120.72;
    const tickIntervalMs = 60000 / (targetBpm * MIDI_CLOCK_PPQN);
    const beatMs = 60000 / targetBpm;

    transport.emitRaw(V51_IN.id, [0xfa], 1000);
    for (let i = 0; i <= MIDI_CLOCK_PPQN * 8; i += 1) {
      const ts = 1000 + i * tickIntervalMs + jitterAt(i);
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }

    expect(Math.abs((clock.getState().detectedBpm ?? 0) - targetBpm)).toBeLessThan(0.35);

    const beat8TrueTs = 1000 + 8 * beatMs;
    const snap = clock.getBeatAtTimestamp(beat8TrueTs);
    const phaseErrMs = (snap.beatPosition - 8) * beatMs;
    expect(Math.abs(phaseErrMs)).toBeLessThan(2.5);

    clock.dispose();
  });

  it('adapts smoothly to mid-take tempo changes and warm free-running-to-start transitions', () => {
    const transport = new MockMidiTransport([V51_IN], []);
    const clock = new MidiClockIn({
      transport,
      bpm: 90,
      now: () => fakeNowMs,
    });

    const interval120 = 60000 / (120 * MIDI_CLOCK_PPQN);
    const interval150 = 60000 / (150 * MIDI_CLOCK_PPQN);

    // Free-running pre-roll at 120 BPM warms detectedBpm.
    let ts = 1000;
    for (let i = 0; i < 30; i += 1) {
      ts = 1000 + i * interval120;
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }
    expect(clock.getState().externalSyncStatus).toBe('free-running');
    expect(clock.getState().detectedBpm).toBeCloseTo(120, 1);

    // Start arrives close to the last free-running tick — tick 0 MUST lock immediately.
    const startTs = ts + 2;
    transport.emitRaw(V51_IN.id, [0xfa], startTs);
    transport.emitRaw(V51_IN.id, [0xf8], startTs);
    expect(clock.getState().externalSyncStatus).toBe('locked');
    expect(clock.getState().isRunning).toBe(true);

    // 2 beats at 120 BPM.
    ts = startTs;
    for (let i = 1; i <= MIDI_CLOCK_PPQN * 2; i += 1) {
      ts = startTs + i * interval120;
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }
    expect(clock.getBeatAtTimestamp(ts).beatPosition).toBeCloseTo(2, 2);

    // Tempo jumps to 150 BPM for 3 beats.
    const jumpTs = ts;
    for (let i = 1; i <= MIDI_CLOCK_PPQN * 3; i += 1) {
      ts = jumpTs + i * interval150;
      fakeNowMs = ts;
      transport.emitRaw(V51_IN.id, [0xf8], ts);
    }

    expect(Math.abs((clock.getState().detectedBpm ?? 0) - 150)).toBeLessThan(0.5);
    expect(Math.abs(clock.getBeatAtTimestamp(ts).beatPosition - 5)).toBeLessThan(0.15);

    clock.dispose();
  });

  it('loopbacks cleanly with MidiClockOut over MockMidiTransport', () => {
    const outTransport = new MockMidiTransport([], [V51_OUT]);
    const inTransport = new MockMidiTransport([V51_IN], []);

    const outClock = new MidiClockOut({
      transport: outTransport,
      bpm: 128,
      now: () => fakeNowMs,
      lookaheadIntervalMs: 20,
      scheduleAheadMs: 80,
      startLeadMs: 40,
    });
    const inClock = new MidiClockIn({
      transport: inTransport,
      now: () => fakeNowMs,
    });

    outClock.start();
    for (let i = 0; i < 120; i += 1) {
      fakeNowMs += 20;
      vi.advanceTimersByTime(20);
    }
    outClock.stop();

    for (const msg of outTransport.getSentMessages()) {
      inTransport.emitRaw(V51_IN.id, msg.bytes, msg.timestampMs ?? fakeNowMs);
      // Capture locked state right before final 0xFC Stop.
      if (msg.bytes[0] === 0xf8) {
        expect(inClock.getState().isRunning).toBe(true);
      }
    }

    expect(inClock.getState().isRunning).toBe(false);
    expect(inClock.getState().detectedBpm).toBeCloseTo(128, 1);

    const sampleTs = 1040 + (60000 / 128) * 3;
    expect(outClock.getBeatAtTimestamp(sampleTs).beatPosition).toBeCloseTo(3, 4);

    outClock.dispose();
    inClock.dispose();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { MockClock } from './mockClock';

describe('MockClock', () => {
  it('supports start, stop, bpm changes, and listener notifications', () => {
    const clock = new MockClock({
      bpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      startPerfMs: 1000,
    });

    const onBeat = vi.fn();
    const onBpm = vi.fn();
    const onState = vi.fn();

    const unsubBeat = clock.onBeat(onBeat);
    const unsubBpm = clock.onBpmChange(onBpm);
    const unsubState = clock.onStateChange(onState);

    expect(clock.getState().isRunning).toBe(false);
    clock.start(1000);
    expect(clock.getState().isRunning).toBe(true);

    const ev0 = clock.emitBeat(0);
    expect(ev0).toMatchObject({
      beatIndex: 0,
      barIndex: 0,
      beatInBar: 1,
      accent: 'downbeat',
      audiblePerfTimeMs: 1000,
    });
    expect(onBeat).toHaveBeenCalledTimes(1);

    clock.setBpm(150, 3000);
    expect(onBpm).toHaveBeenCalledWith(150);
    expect(clock.getBeatAtTimestamp(3400).beatPosition).toBeCloseTo(5.0, 6);

    const ev4 = clock.emitBeat(4);
    expect(ev4.barIndex).toBe(1);
    expect(ev4.beatInBar).toBe(1);
    expect(clock.getState().currentBar).toBe(2);

    clock.stop();
    expect(clock.getState().isRunning).toBe(false);
    expect(onState).toHaveBeenCalled();

    unsubBeat();
    unsubBpm();
    unsubState();
    clock.emitBeat(5);
    expect(onBeat).toHaveBeenCalledTimes(2);
  });
});

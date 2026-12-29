import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIMING_TARGET_PRESET_ID,
  TIMING_TARGET_PRESETS,
  analyzeTimingHits,
  computeLiveDrift,
  computePctWithinMs,
  getTimingTargetPreset,
  isTimingTargetPresetId,
  quantizeHits,
  type RawBeatHit,
} from './index';

function makeBarHits(barIndex: number, offsetMs: number, bpm = 100): RawBeatHit[] {
  const beatMs = 60000 / bpm;
  const startBeat = barIndex * 4;
  return [0, 1, 2, 3].map((beat) => ({
    timestampMs: (startBeat + beat) * beatMs + offsetMs,
    beatPosition: startBeat + beat + offsetMs / beatMs,
    bpmAtHit: bpm,
    midiNote: beat % 2 === 0 ? 36 : 38,
    velocity7: 90,
    velocity14: 11520,
    hiHatCc4: null,
    groupId: beat % 2 === 0 ? 'kick' : 'snare',
    padLabel: beat % 2 === 0 ? 'Kick' : 'Snare',
    articulationId: beat % 2 === 0 ? 'kick' : 'snare-head',
  }));
}

describe('timing target presets', () => {
  it('defines beginner, standard, and studio presets with expected thresholds and safe fallbacks', () => {
    expect(DEFAULT_TIMING_TARGET_PRESET_ID).toBe('standard');
    expect(TIMING_TARGET_PRESETS.map((p) => p.id)).toEqual(['beginner', 'standard', 'studio']);

    const beginner = getTimingTargetPreset('beginner');
    expect(beginner.onTimeHalfWidthMs).toBe(25);
    expect(beginner.onTimeHalfWidthPct).toBe(20);
    expect(beginner.pocketTargetMs).toBe(25);
    expect(beginner.outlierThresholdMs).toBe(65);
    expect(beginner.outlierPctThreshold).toBe(45);
    expect(beginner.driftSteadyMsPerBar).toBe(20);
    expect(beginner.driftSteadyBpm).toBe(1.0);
    expect(beginner.simplifiedLiveDisplay).toBe(true);

    const standard = getTimingTargetPreset('standard');
    expect(standard.onTimeHalfWidthMs).toBe(10);
    expect(standard.onTimeHalfWidthPct).toBe(10);
    expect(standard.pocketTargetMs).toBe(10);
    expect(standard.outlierThresholdMs).toBe(45);
    expect(standard.outlierPctThreshold).toBe(40);
    expect(standard.driftSteadyMsPerBar).toBe(5.0);
    expect(standard.driftSteadyBpm).toBe(0.25);
    expect(standard.simplifiedLiveDisplay).toBe(false);

    const studio = getTimingTargetPreset('studio');
    expect(studio.onTimeHalfWidthMs).toBe(6);
    expect(studio.onTimeHalfWidthPct).toBe(6);
    expect(studio.pocketTargetMs).toBe(5);
    expect(studio.outlierThresholdMs).toBe(25);
    expect(studio.outlierPctThreshold).toBe(25);
    expect(studio.driftSteadyMsPerBar).toBe(3.0);
    expect(studio.driftSteadyBpm).toBe(0.15);
    expect(studio.simplifiedLiveDisplay).toBe(false);

    expect(isTimingTargetPresetId('beginner')).toBe(true);
    expect(isTimingTargetPresetId('standard')).toBe(true);
    expect(isTimingTargetPresetId('studio')).toBe(true);
    expect(isTimingTargetPresetId('pro')).toBe(false);
    expect(getTimingTargetPreset(undefined).id).toBe('standard');
  });

  it('computes computePctWithinMs accurately for empty and multi-threshold hit sets', () => {
    expect(computePctWithinMs([], 10)).toBe(0);

    const hits = quantizeHits(
      [
        ...makeBarHits(0, 4, 100),
        ...makeBarHits(1, 9, 100),
        ...makeBarHits(2, 22, 100),
        ...makeBarHits(3, 32, 100),
      ],
      4,
      4,
    );
    expect(computePctWithinMs(hits, 5)).toBeCloseTo(25, 5);
    expect(computePctWithinMs(hits, 10)).toBeCloseTo(50, 5);
    expect(computePctWithinMs(hits, 25)).toBeCloseTo(75, 5);
  });

  it('evaluates the same beginner-style take gently under beginner and strictly under studio', () => {
    // Spread within ±20 ms, gentle +0.6 bpm rushing drift (~14 ms/bar @ 100 bpm)
    const raw: RawBeatHit[] = [
      ...makeBarHits(0, 20, 100),
      ...makeBarHits(1, 6, 100),
      ...makeBarHits(2, -8, 100),
      ...makeBarHits(3, -22, 100),
    ];

    const beginner = getTimingTargetPreset('beginner');
    const standard = getTimingTargetPreset('standard');
    const studio = getTimingTargetPreset('studio');

    const bAnalysis = analyzeTimingHits(raw, {
      subdivisionMode: 4,
      outlierThresholdMs: beginner.outlierThresholdMs,
      outlierPctThreshold: beginner.outlierPctThreshold,
      onTimeHalfWidthMs: beginner.onTimeHalfWidthMs,
      onTimeHalfWidthPct: beginner.onTimeHalfWidthPct,
    });
    const sAnalysis = analyzeTimingHits(raw, {
      subdivisionMode: 4,
      outlierThresholdMs: standard.outlierThresholdMs,
      outlierPctThreshold: standard.outlierPctThreshold,
      onTimeHalfWidthMs: standard.onTimeHalfWidthMs,
      onTimeHalfWidthPct: standard.onTimeHalfWidthPct,
    });
    const pAnalysis = analyzeTimingHits(raw, {
      subdivisionMode: 4,
      outlierThresholdMs: studio.outlierThresholdMs,
      outlierPctThreshold: studio.outlierPctThreshold,
      onTimeHalfWidthMs: studio.onTimeHalfWidthMs,
      onTimeHalfWidthPct: studio.onTimeHalfWidthPct,
    });

    // Pocket percentage & green bins widen under beginner
    expect(computePctWithinMs(bAnalysis.hits, beginner.pocketTargetMs)).toBe(100);
    expect(computePctWithinMs(sAnalysis.hits, standard.pocketTargetMs)).toBe(50);
    expect(computePctWithinMs(pAnalysis.hits, studio.pocketTargetMs)).toBe(0);

    expect(
      bAnalysis.histogramMs.bins
        .filter((b) => b.zone === 'on-time')
        .reduce((s, b) => s + b.count, 0),
    ).toBeGreaterThan(
      pAnalysis.histogramMs.bins
        .filter((b) => b.zone === 'on-time')
        .reduce((s, b) => s + b.count, 0),
    );

    // Drift steady band: steady for beginner, rushing for standard & studio
    expect(
      computeLiveDrift(bAnalysis.hits, 4, {
        steadyMsPerBar: beginner.driftSteadyMsPerBar,
        steadyBpm: beginner.driftSteadyBpm,
      }).status,
    ).toBe('steady');
    expect(
      computeLiveDrift(sAnalysis.hits, 4, {
        steadyMsPerBar: standard.driftSteadyMsPerBar,
        steadyBpm: standard.driftSteadyBpm,
      }).status,
    ).toBe('rushing');
    expect(
      computeLiveDrift(pAnalysis.hits, 4, {
        steadyMsPerBar: studio.driftSteadyMsPerBar,
        steadyBpm: studio.driftSteadyBpm,
      }).status,
    ).toBe('rushing');
  });
});

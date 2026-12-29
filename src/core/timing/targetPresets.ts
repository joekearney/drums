export type TimingTargetPresetId = 'beginner' | 'standard' | 'studio';

export interface TimingTargetPreset {
  readonly id: TimingTargetPresetId;
  readonly label: string;
  readonly description: string;
  readonly onTimeHalfWidthMs: number;
  readonly onTimeHalfWidthPct: number;
  readonly pocketTargetMs: number;
  readonly outlierThresholdMs: number;
  readonly outlierPctThreshold: number;
  readonly driftSteadyMsPerBar: number;
  readonly driftSteadyBpm: number;
  readonly simplifiedLiveDisplay: boolean;
}

export const DEFAULT_TIMING_TARGET_PRESET_ID: TimingTargetPresetId = 'standard';

export const TIMING_TARGET_PRESETS: readonly TimingTargetPreset[] = [
  {
    id: 'beginner',
    label: 'Beginner',
    description: '±25 ms pocket, directional Ahead / On / Behind feel & steady tempo focus',
    onTimeHalfWidthMs: 25,
    onTimeHalfWidthPct: 20,
    pocketTargetMs: 25,
    outlierThresholdMs: 65,
    outlierPctThreshold: 45,
    driftSteadyMsPerBar: 20,
    driftSteadyBpm: 1.0,
    simplifiedLiveDisplay: true,
  },
  {
    id: 'standard',
    label: 'Standard',
    description: '±10 ms pocket, full ms & ±bpm live readouts',
    onTimeHalfWidthMs: 10,
    onTimeHalfWidthPct: 10,
    pocketTargetMs: 10,
    outlierThresholdMs: 45,
    outlierPctThreshold: 40,
    driftSteadyMsPerBar: 5.0,
    driftSteadyBpm: 0.25,
    simplifiedLiveDisplay: false,
  },
  {
    id: 'studio',
    label: 'Studio',
    description: '±6 ms pocket, ±5 ms headline target & strict outlier/drift bands',
    onTimeHalfWidthMs: 6,
    onTimeHalfWidthPct: 6,
    pocketTargetMs: 5,
    outlierThresholdMs: 25,
    outlierPctThreshold: 25,
    driftSteadyMsPerBar: 3.0,
    driftSteadyBpm: 0.15,
    simplifiedLiveDisplay: false,
  },
];

const PRESET_MAP: Readonly<Record<TimingTargetPresetId, TimingTargetPreset>> = {
  beginner: TIMING_TARGET_PRESETS[0]!,
  standard: TIMING_TARGET_PRESETS[1]!,
  studio: TIMING_TARGET_PRESETS[2]!,
};

export function isTimingTargetPresetId(value: unknown): value is TimingTargetPresetId {
  return value === 'beginner' || value === 'standard' || value === 'studio';
}

export function getTimingTargetPreset(id: TimingTargetPresetId | undefined): TimingTargetPreset {
  if (id !== undefined && id in PRESET_MAP) {
    return PRESET_MAP[id];
  }
  return PRESET_MAP[DEFAULT_TIMING_TARGET_PRESET_ID];
}

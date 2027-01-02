export type BeatMapStatus = 'draft' | 'approved';
export type BeatMapMode = 'constant-grid' | 'adaptive-tempo';
export type BeatMapModeOverride = 'auto' | BeatMapMode;
export type BeatMapOctaveMode = 'auto' | 'half' | 'double';
export type BeatMapMeterValue = 2 | 3 | 4 | 5 | 6 | 7 | 12;
export type BeatMapMeterOverride = 'auto' | BeatMapMeterValue;

export type BeatMapFlagKind =
  | 'intro_silence'
  | 'trailing_silence'
  | 'octave_ambiguity'
  | 'low_confidence'
  | 'tempo_jump'
  | 'downbeat_uncertainty'
  | 'phase_mismatch'
  | 'tempo_change'
  | 'user_note';

export type BeatMapFlagSeverity = 'info' | 'warning' | 'critical';
export type BeatMapFlagReviewStatus = 'open' | 'approved' | 'dismissed';
export type BeatMapFlagSource = 'auto' | 'user';

export interface BeatMapClickStyle {
  readonly accentDownbeat: boolean;
  readonly countInBars: 0 | 1 | 2;
  readonly muteInFlaggedSilence: boolean;
  readonly volume: number;
}

export const DEFAULT_BEATMAP_CLICK_STYLE: BeatMapClickStyle = {
  accentDownbeat: false,
  countInBars: 1,
  muteInFlaggedSilence: true,
  volume: 0.8,
};

export interface BeatMapExtractionConfig {
  readonly tracker: 'beat-this-final0';
  readonly solver: 'drift-guard-v1';
  readonly inputSource: 'full_mix' | 'fusion_65_35' | 'drums';
  readonly resampler: 'soxr_hq';
  readonly stemSeparator?: 'bs-roformer-sw' | 'demucs-mlx-htdemucs' | 'htdemucs-mps';
  readonly stemMethod?: 'direct_sum';
  readonly uniformGainScale?: number;
  readonly logitsRef?: string;
}

export interface BeatMapSolverKnobs {
  readonly modeOverride: BeatMapModeOverride;
  readonly bpmHint: number | null;
  readonly octaveMode: BeatMapOctaveMode;
  readonly meterOverride: BeatMapMeterOverride;
  readonly downbeatPhaseOffset: number;
  readonly stiffness: number;
  readonly defaultClickStyle: BeatMapClickStyle;
}

export interface BeatMapGridInfo {
  readonly autoMode: BeatMapMode;
  readonly chosenMode: BeatMapMode;
  readonly snappedBpm: number | null;
  readonly snappedToInteger: boolean;
  readonly medianBpm: number;
  readonly hcResMedMs: number;
  readonly hcResP95Ms: number;
  readonly driftBpmPerMin: number;
}

export interface BeatMapDownbeatInfo {
  readonly meter: number;
  readonly phase: number;
  readonly phaseMargin: number;
  readonly meterScores: Readonly<Record<string, number>>;
  readonly ambiguousBars: readonly number[];
}

export interface BeatMapTempoCandidate {
  readonly bpm: number;
  readonly label: string;
  readonly octaveFactor: number;
}

export interface BeatMapSectionSplit {
  readonly timeSec: number;
  readonly bpmHint?: number;
  readonly modeOverride?: BeatMapModeOverride;
}

export interface BeatMapTimeSignature {
  readonly startBeatIndex: number;
  readonly numerator: number;
  readonly denominator: 4 | 8;
}

export interface BeatMapBeat {
  readonly timeSec: number;
  readonly confidence: number;
  readonly isDownbeat: boolean;
  readonly barIndex: number;
  readonly beatInBar: number;
  readonly pinned?: boolean;
  readonly inferred?: boolean;
}

export interface BeatMapAnchor {
  readonly timeSec: number;
  readonly beatIndex?: number;
  readonly isDownbeat?: boolean;
}

export interface BeatMapFlaggedRegion {
  readonly id: string;
  readonly kind: BeatMapFlagKind;
  readonly severity: BeatMapFlagSeverity;
  readonly startSec: number;
  readonly endSec: number;
  readonly reason: string;
  readonly metric?: number;
  readonly reviewStatus?: BeatMapFlagReviewStatus;
  readonly source?: BeatMapFlagSource;
  readonly boundsEdited?: boolean;
}

export interface BeatMapV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly trackId: string;
  readonly revision: number;
  readonly baseRevision?: number;
  readonly status: BeatMapStatus;
  readonly durationSec: number;
  readonly globalOffsetMs: number;
  readonly extractionConfig: BeatMapExtractionConfig;
  readonly solverKnobs: BeatMapSolverKnobs;
  readonly gridInfo: BeatMapGridInfo;
  readonly downbeatInfo: BeatMapDownbeatInfo;
  readonly tempoCandidates: readonly BeatMapTempoCandidate[];
  readonly sectionSplits: readonly BeatMapSectionSplit[];
  readonly timeSignatures: readonly BeatMapTimeSignature[];
  readonly beats: readonly BeatMapBeat[];
  readonly anchors: readonly BeatMapAnchor[];
  readonly flaggedRegions: readonly BeatMapFlaggedRegion[];
  readonly localBpmCurve1Hz: readonly number[];
  readonly solveTimeMs?: number;
}

export type BeatMapValidationResult =
  | { readonly ok: true; readonly value: BeatMapV1 }
  | { readonly ok: false; readonly error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateBeatMapV1(raw: unknown): BeatMapValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'BeatMap must be a JSON object.' };
  }
  if (raw.schemaVersion !== 1) {
    return {
      ok: false,
      error: `Unsupported BeatMap schemaVersion: ${String(raw.schemaVersion)} (expected 1).`,
    };
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    return { ok: false, error: 'BeatMap "id" must be a non-empty string.' };
  }
  if (typeof raw.trackId !== 'string' || raw.trackId.trim().length === 0) {
    return { ok: false, error: 'BeatMap "trackId" must be a non-empty string.' };
  }
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) {
    return { ok: false, error: 'BeatMap "revision" must be a positive integer.' };
  }
  if (raw.status !== 'draft' && raw.status !== 'approved') {
    return { ok: false, error: `Invalid BeatMap status: ${String(raw.status)}.` };
  }
  if (!isFiniteNumber(raw.durationSec) || raw.durationSec < 0) {
    return { ok: false, error: 'BeatMap "durationSec" must be a non-negative finite number.' };
  }
  if (!isFiniteNumber(raw.globalOffsetMs)) {
    return { ok: false, error: 'BeatMap "globalOffsetMs" must be a finite number.' };
  }
  if (!isPlainObject(raw.gridInfo) || !isFiniteNumber(raw.gridInfo.medianBpm)) {
    return { ok: false, error: 'BeatMap "gridInfo.medianBpm" must be a finite number.' };
  }
  if (!isPlainObject(raw.downbeatInfo) || !isFiniteNumber(raw.downbeatInfo.meter)) {
    return { ok: false, error: 'BeatMap "downbeatInfo.meter" must be a finite number.' };
  }
  if (!isPlainObject(raw.solverKnobs) || !isPlainObject(raw.solverKnobs.defaultClickStyle)) {
    return { ok: false, error: 'BeatMap "solverKnobs.defaultClickStyle" must be an object.' };
  }
  if (!Array.isArray(raw.beats) || raw.beats.length === 0) {
    return { ok: false, error: 'BeatMap "beats" must be a non-empty array.' };
  }

  let prevTime = -Infinity;
  for (let i = 0; i < raw.beats.length; i += 1) {
    const b = raw.beats[i];
    if (!isPlainObject(b) || !isFiniteNumber(b.timeSec)) {
      return { ok: false, error: `BeatMap "beats[${i}].timeSec" must be a finite number.` };
    }
    if (b.timeSec <= prevTime) {
      return {
        ok: false,
        error: `BeatMap "beats[${i}].timeSec" (${b.timeSec}) must be strictly greater than previous beat (${prevTime}).`,
      };
    }
    prevTime = b.timeSec;
    if (!isFiniteNumber(b.confidence)) {
      return { ok: false, error: `BeatMap "beats[${i}].confidence" must be a finite number.` };
    }
    if (typeof b.isDownbeat !== 'boolean') {
      return { ok: false, error: `BeatMap "beats[${i}].isDownbeat" must be a boolean.` };
    }
    if (!isFiniteNumber(b.barIndex) || !isFiniteNumber(b.beatInBar)) {
      return { ok: false, error: `BeatMap "beats[${i}]" must include numeric barIndex/beatInBar.` };
    }
  }

  if (!Array.isArray(raw.timeSignatures)) {
    return { ok: false, error: 'BeatMap "timeSignatures" must be an array.' };
  }
  if (!Array.isArray(raw.flaggedRegions)) {
    return { ok: false, error: 'BeatMap "flaggedRegions" must be an array.' };
  }
  if (!Array.isArray(raw.anchors)) {
    return { ok: false, error: 'BeatMap "anchors" must be an array.' };
  }
  if (!Array.isArray(raw.localBpmCurve1Hz)) {
    return { ok: false, error: 'BeatMap "localBpmCurve1Hz" must be an array.' };
  }

  return { ok: true, value: raw as unknown as BeatMapV1 };
}

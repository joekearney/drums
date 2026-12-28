import type { InstrumentGroupId } from '../kit';

export type SubdivisionGrid = 1 | 2 | 3 | 4 | 6;
export type SubdivisionMode = 'auto' | SubdivisionGrid;
export type DetectedSubdivisionFeel = 'straight' | 'triplet';
export type NoteTerminology = 'uk' | 'us';

export interface RawBeatHit {
  readonly timestampMs: number;
  readonly beatPosition: number;
  readonly bpmAtHit: number;
  readonly midiNote: number;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hiHatCc4: number | null;
  readonly groupId?: InstrumentGroupId;
  readonly padLabel?: string;
  readonly articulationId?: string;
}

export interface QuantizedHit {
  readonly hit: RawBeatHit;
  readonly subdivision: SubdivisionGrid;
  readonly gridIndex: number;
  readonly gridBeatPosition: number;
  readonly errorBeats: number;
  readonly errorMs: number;
  readonly errorPctOfSubdivision: number;
  readonly subdivisionDurationMs: number;
  readonly barIndex: number;
  readonly isOutlier: boolean;
}

export interface SubdivisionDetectionResult {
  readonly subdivision: SubdivisionGrid;
  readonly feel: DetectedSubdivisionFeel;
  readonly mode: SubdivisionMode;
  readonly isAuto: boolean;
  readonly straightRmsMs: number;
  readonly triplet3RmsMs: number;
  readonly triplet6RmsMs: number;
}

export interface TimingStats {
  readonly count: number;
  readonly meanMs: number;
  readonly stdDevMs: number;
  readonly medianMs: number;
  readonly q1Ms: number;
  readonly q3Ms: number;
  readonly iqrMs: number;
  readonly pctWithin10ms: number;
  readonly pctWithin20ms: number;
  readonly outlierCount: number;
  readonly meanPctOfSubdivision: number;
  readonly stdDevPctOfSubdivision: number;
  readonly medianPctOfSubdivision: number;
  readonly iqrPctOfSubdivision: number;
}

export type TimingZone = 'early' | 'on-time' | 'late';

export interface HistogramBin {
  readonly min: number;
  readonly max: number;
  readonly center: number;
  readonly count: number;
  readonly fraction: number;
  readonly zone: TimingZone;
}

export interface HistogramData {
  readonly unit: 'ms' | 'pct';
  readonly range: number;
  readonly binWidth: number;
  readonly bins: readonly HistogramBin[];
  readonly maxBinCount: number;
  readonly totalCount: number;
  readonly underflowCount: number;
  readonly overflowCount: number;
  readonly mean: number;
  readonly stdDev: number;
  readonly median: number;
  readonly q1: number;
  readonly q3: number;
}

export interface DriftPoint {
  readonly barIndex: number;
  readonly meanMs: number;
  readonly stdDevMs: number;
  readonly medianMs: number;
  readonly count: number;
}

export interface MusicalBoundary {
  readonly offsetMs: number;
  readonly shortLabel: string;
  readonly label: string;
  readonly isSnapBoundary: boolean;
}

export interface QuantizeOptions {
  readonly subdivisionMode?: SubdivisionMode;
  readonly beatsPerBar?: number;
  readonly outlierThresholdMs?: number;
  readonly histogramRangeMs?: number;
  readonly histogramBinWidthMs?: number;
}

export interface TimingAnalysis {
  readonly detection: SubdivisionDetectionResult;
  readonly hits: readonly QuantizedHit[];
  readonly stats: TimingStats;
  readonly histogramMs: HistogramData;
  readonly histogramPct: HistogramData;
  readonly driftByBar: readonly DriftPoint[];
}

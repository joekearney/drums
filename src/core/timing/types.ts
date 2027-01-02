import type { InstrumentGroupId } from '../kit';

export type SubdivisionGrid = 1 | 2 | 3 | 4 | 6;
export type SubdivisionMode = 'auto' | SubdivisionGrid;
export type DetectedSubdivisionFeel = 'straight' | 'triplet';
export type NoteTerminology = 'uk' | 'us';
export type TimingReferenceMode = 'clock' | 'adaptive';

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
  readonly unwrapShift?: -1 | 0 | 1;
  readonly rawGridIndex?: number;
  readonly rawErrorMs?: number;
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
  readonly q1Ms: number;
  readonly q3Ms: number;
  readonly meanPct: number;
  readonly stdDevPct: number;
  readonly medianPct: number;
  readonly q1Pct: number;
  readonly q3Pct: number;
  readonly outlierCount: number;
  readonly count: number;
}

export interface PadBreakdown {
  readonly articulationId: string;
  readonly padLabel: string;
  readonly midiNotes: readonly number[];
  readonly groupId: InstrumentGroupId;
  readonly stats: TimingStats;
  readonly histogramMs: HistogramData;
  readonly histogramPct: HistogramData;
}

export interface GroupBreakdown {
  readonly groupId: InstrumentGroupId;
  readonly stats: TimingStats;
  readonly histogramMs: HistogramData;
  readonly histogramPct: HistogramData;
  readonly pads: readonly PadBreakdown[];
}

export interface HighDriftBar {
  readonly barIndex: number;
  readonly medianMs: number;
  readonly deltaFromOverallMs: number;
  readonly tomHitCount: number;
  readonly totalHitCount: number;
  readonly isLikelyFill: boolean;
}

export interface GrooveFillComparison {
  readonly grooveStats: TimingStats;
  readonly fillStats: TimingStats;
  readonly grooveMedianDeltaMs: number | null;
  readonly highDriftBars: readonly HighDriftBar[];
  readonly groupSpreadMs: number;
  readonly insights: readonly string[];
}

export type WrapDirection = 'rushing-wrap' | 'dragging-wrap' | 'mixed';

export interface WrapAroundTransition {
  readonly prevHitIndex: number;
  readonly nextHitIndex: number;
  readonly barIndex: number;
  readonly prevErrorMs: number;
  readonly nextErrorMs: number;
  readonly prevErrorPct: number;
  readonly nextErrorPct: number;
  readonly direction: 'rushing-wrap' | 'dragging-wrap';
}

export interface BarWrapFlag {
  readonly barIndex: number;
  readonly direction: WrapDirection;
  readonly transitionCount: number;
  readonly edgeHitCount: number;
  readonly snapBoundaryMs: number;
  readonly transitions: readonly WrapAroundTransition[];
  readonly reason: string;
}

export interface WrapAroundReport {
  readonly hasWrapAround: boolean;
  readonly flaggedBars: readonly BarWrapFlag[];
  readonly flaggedBarIndices: readonly number[];
  readonly totalTransitions: number;
}

export interface MusicalBoundary {
  readonly offsetMs: number;
  readonly shortLabel: string;
  readonly label: string;
  readonly isSnapBoundary: boolean;
}

/**
 * Structural beat↔time interface implemented by `BeatMapTimeline` (lives here so
 * `src/core/timing` never imports from `src/core/clock`).
 */
export interface BeatTimeMap {
  getTimeMsForBeat(beatPosition: number): number;
  getBeatDurationMsAtBeat(beatPosition: number): number;
  getBpmAtBeat(beatPosition: number): number;
}

/**
 * Structural variable-meter bar table interface implemented by `BeatMapTimeline`.
 */
export interface BeatMeterMap {
  getBarIndexForBeat(beatPosition: number): number;
  getBarStartBeat(barIndex: number): number;
  getBeatsInBar(barIndex: number): number;
}

export interface QuantizeOptions {
  readonly subdivisionMode?: SubdivisionMode;
  readonly beatsPerBar?: number;
  readonly outlierThresholdMs?: number;
  readonly outlierPctThreshold?: number;
  readonly onTimeHalfWidthMs?: number;
  readonly onTimeHalfWidthPct?: number;
  readonly histogramRangeMs?: number;
  readonly histogramBinWidthMs?: number;
  readonly adaptivePlacement?: boolean;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly timeMap?: BeatTimeMap;
  readonly meterMap?: BeatMeterMap;
}

export type DriftDirection = 'rushing' | 'dragging';
export type LiveDriftStatus = 'insufficient' | 'steady' | 'rushing' | 'dragging';

export interface LiveDriftMetrics {
  readonly status: LiveDriftStatus;
  readonly rateMsPerBar: number;
  readonly impliedBpmDelta: number;
  readonly effectiveBpm: number;
  readonly nominalBpm: number;
  readonly spanBeats: number;
  readonly hitCount: number;
}

export interface DriftPhaseAnchor {
  readonly barIndex: number;
  readonly centerBeat: number;
  readonly medianMs: number;
}

export interface DriftSegment {
  readonly startBarIndex: number;
  readonly endBarIndex: number;
  readonly barCount: number;
  readonly direction: DriftDirection;
  readonly startMedianMs: number;
  readonly endMedianMs: number;
  readonly deltaMs: number;
  readonly rateMsPerBar: number;
  readonly nominalBpm: number;
  readonly effectiveBpm: number;
  readonly impliedBpmDelta: number;
}

export interface DriftCompensationSummary {
  readonly anchors: readonly DriftPhaseAnchor[];
  readonly segments: readonly DriftSegment[];
  readonly unwrappedHitCount: number;
  readonly rawStats: TimingStats;
  readonly compensatedStats: TimingStats;
  readonly compensatedHistogramMs: HistogramData;
  readonly compensatedHistogramPct: HistogramData;
  readonly compensatedHits: readonly QuantizedHit[];
  readonly stdDevReductionMs: number;
  readonly within10msGainPct: number;
  readonly hasSignificantDrift: boolean;
  readonly insights: readonly string[];
}

export interface TimingAnalysis {
  readonly detection: SubdivisionDetectionResult;
  readonly hits: readonly QuantizedHit[];
  readonly stats: TimingStats;
  readonly histogramMs: HistogramData;
  readonly histogramPct: HistogramData;
  readonly driftByBar: readonly DriftPoint[];
}

export type VelocityDynamicLayer = 'uniform' | 'ghost' | 'accent';
export type VelocityHistogramColorMode = 'default' | 'beat-role' | 'dynamic-layer';

export interface DynamicsStats {
  readonly count: number;
  readonly hiResCount: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly stdDev: number;
  readonly median: number;
  readonly q1: number;
  readonly q3: number;
  readonly iqr: number;
  readonly cvPct: number;
  readonly pctWithin10Vel: number;
}

export interface DynamicLayerSplit {
  readonly isBimodal: boolean;
  readonly splitVelocity: number | null;
  readonly separation: number;
  readonly varianceExplained: number;
  readonly ghostStats: DynamicsStats | null;
  readonly accentStats: DynamicsStats | null;
}

export interface BeatPositionDynamics {
  readonly onBeatStats: DynamicsStats;
  readonly offBeatStats: DynamicsStats;
  readonly medianDelta: number | null;
}

export interface VelocityHistogramBin {
  readonly min: number;
  readonly max: number;
  readonly center: number;
  readonly count: number;
  readonly fraction: number;
  readonly onBeatCount: number;
  readonly offBeatCount: number;
  readonly layer: VelocityDynamicLayer;
}

export interface VelocityHistogramData {
  readonly binWidth: number;
  readonly bins: readonly VelocityHistogramBin[];
  readonly maxBinCount: number;
  readonly totalCount: number;
  readonly mean: number;
  readonly stdDev: number;
  readonly median: number;
  readonly q1: number;
  readonly q3: number;
  readonly layerSplit: DynamicLayerSplit;
}

export interface PadDynamicsBreakdown {
  readonly articulationId: string;
  readonly padLabel: string;
  readonly midiNotes: readonly number[];
  readonly groupId: InstrumentGroupId;
  readonly stats: DynamicsStats;
  readonly beatPosition: BeatPositionDynamics;
  readonly histogram: VelocityHistogramData;
}

export interface GroupDynamicsBreakdown {
  readonly groupId: InstrumentGroupId;
  readonly stats: DynamicsStats;
  readonly beatPosition: BeatPositionDynamics;
  readonly histogram: VelocityHistogramData;
  readonly pads: readonly PadDynamicsBreakdown[];
}

export interface DynamicsAnalysis {
  readonly stats: DynamicsStats;
  readonly beatPosition: BeatPositionDynamics;
  readonly histogram: VelocityHistogramData;
  readonly groups: readonly GroupDynamicsBreakdown[];
  readonly insights: readonly string[];
}

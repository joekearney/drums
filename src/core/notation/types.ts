import type { TimeSignature } from '../clock';
import type { SubdivisionGrid, TimingZone, WrapAroundReport } from '../timing';

export type DrumVoiceId =
  | 'kick'
  | 'hihat-pedal'
  | 'snare'
  | 'snare-xstick'
  | 'snare-rim'
  | 'tom-high'
  | 'tom-mid'
  | 'tom-floor'
  | 'tom-low-floor'
  | 'hihat-closed'
  | 'hihat-open'
  | 'ride'
  | 'ride-bell'
  | 'crash-1'
  | 'crash-2'
  | 'other';

export type DrumStemVoice = 'hands' | 'feet';

export type DrumNoteheadShape = 'normal' | 'x' | 'circle-x' | 'diamond';

export interface DrumVoiceSpec {
  readonly voiceId: DrumVoiceId;
  /** Treble-clef reference coordinate for percussion clef (e.g. 'f/4', 'c/5', 'g/5'). */
  readonly staffKey: string;
  readonly notehead: DrumNoteheadShape;
  readonly stemVoice: DrumStemVoice;
  readonly openHiHat?: boolean;
  readonly label: string;
}

export type NoteDurationCode = 'w' | 'h' | 'q' | '8' | '16' | '32';

export interface TupletSpec {
  readonly numNotes: number;
  readonly notesOccupied: number;
}

export interface DrumNoteHead {
  readonly id: string;
  readonly voiceId: DrumVoiceId;
  readonly staffKey: string;
  readonly notehead: DrumNoteheadShape;
  readonly padLabel: string;
  readonly midiNote: number;
  readonly velocity7: number;
  readonly hiHatCc4: number | null;
  readonly errorMs: number;
  readonly errorPctOfSubdivision: number;
  readonly zone: TimingZone;
  readonly isOutlier: boolean;
  readonly isGhost: boolean;
  readonly isAccent: boolean;
  readonly isFlam: boolean;
  readonly openHiHat: boolean;
}

export interface DrumNoteEvent {
  readonly kind: 'note';
  readonly duration: NoteDurationCode;
  readonly dots: 0 | 1;
  readonly ticks: number;
  readonly heads: readonly DrumNoteHead[];
  readonly beamGroupId: string | null;
  readonly tupletGroupId: string | null;
  readonly tuplet?: TupletSpec;
}

export interface DrumRestEvent {
  readonly kind: 'rest';
  readonly duration: NoteDurationCode;
  readonly dots: 0 | 1;
  readonly ticks: number;
  readonly tupletGroupId: string | null;
  readonly tuplet?: TupletSpec;
}

export type DrumRhythmEvent = DrumNoteEvent | DrumRestEvent;

export type UnknownBeatReason = 'collision' | 'scatter';
export type UnknownBarReason = 'wrap-around' | 'high-outliers' | 'unresolvable';

export interface SpelledBeatSlot {
  readonly kind: 'spelled';
  readonly beatStart: number;
  readonly beatSpan: number;
  readonly ticks: number;
  readonly events: readonly DrumRhythmEvent[];
}

export interface UnknownBeatSlot {
  readonly kind: 'unknown-beat';
  readonly beatStart: number;
  readonly beatSpan: number;
  readonly ticks: number;
  readonly hitCount: number;
  readonly reason: UnknownBeatReason;
}

export type DrumBeatSlot = SpelledBeatSlot | UnknownBeatSlot;

export interface TranscribedDrumBar {
  readonly kind: 'transcribed';
  readonly barIndex: number;
  readonly timeSignature: TimeSignature;
  readonly subdivision: SubdivisionGrid;
  readonly totalTicks: number;
  readonly hands: readonly DrumBeatSlot[];
  readonly feet: readonly DrumBeatSlot[];
  readonly hitCount: number;
  readonly outlierRatio: number;
  readonly isWrapFlagged: boolean;
}

export interface UnknownDrumBar {
  readonly kind: 'unknown-bar';
  readonly barIndex: number;
  readonly timeSignature: TimeSignature;
  readonly hitCount: number;
  readonly outlierRatio: number;
  readonly reason: UnknownBarReason;
}

export type DrumBar = TranscribedDrumBar | UnknownDrumBar;

export interface TranscribeOptions {
  readonly timeSignature: TimeSignature;
  readonly subdivision: SubdivisionGrid;
  readonly wrapReport?: WrapAroundReport;
  readonly maxBarOutlierRatio?: number;
  readonly driftTolerant?: boolean;
  readonly onTimeHalfWidthMs?: number;
  readonly outlierThresholdMs?: number;
  readonly outlierPctThreshold?: number;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly getTimeSignatureForBar?: (barIndex: number) => TimeSignature;
  readonly getBarStartBeat?: (barIndex: number) => number;
}

export interface RollingNotationOptions {
  readonly timeSignature: TimeSignature;
  readonly subdivision: SubdivisionGrid;
  readonly windowBars: number;
  readonly currentTakeBeat: number;
  readonly beatDurationMs: number;
  readonly isRunning: boolean;
  readonly settleGraceMs?: number;
  readonly maxBarOutlierRatio?: number;
  readonly driftTolerant?: boolean;
  readonly onTimeHalfWidthMs?: number;
  readonly outlierThresholdMs?: number;
  readonly outlierPctThreshold?: number;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly startBarOverride?: number | null;
  readonly getTimeSignatureForBar?: (barIndex: number) => TimeSignature;
  readonly getBarStartBeat?: (barIndex: number) => number;
  readonly getBarIndexForBeat?: (beatPosition: number) => number;
}

export interface RollingNotationBarSlot {
  readonly barIndex: number;
  readonly isFrozen: boolean;
  readonly isActive: boolean;
  readonly bar: DrumBar;
}

export interface RollingNotationWindow {
  readonly isCountingIn: boolean;
  readonly activeBarIndex: number;
  readonly startBarIndex: number;
  readonly maxStartBarIndex: number;
  readonly isFollowingLive: boolean;
  readonly windowBars: number;
  readonly frozenBeforeBarIndex: number;
  readonly slots: readonly RollingNotationBarSlot[];
}

import type { BeatAccent, BeatSnapshot, TimeSignature } from './types';

export const MIN_BPM = 30;
export const MAX_BPM = 300;
export const DEFAULT_BPM = 120;

export const TIME_SIGNATURE_PRESETS: readonly TimeSignature[] = [
  { numerator: 3, denominator: 4 },
  { numerator: 4, denominator: 4 },
  { numerator: 5, denominator: 4 },
  { numerator: 6, denominator: 8 },
];

export const DEFAULT_TIME_SIGNATURE: TimeSignature = { numerator: 4, denominator: 4 };

export function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return DEFAULT_BPM;
  return Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(bpm * 10) / 10));
}

export function bpmToBeatDurationMs(bpm: number): number {
  return 60000 / clampBpm(bpm);
}

export function timeSignatureKey(ts: TimeSignature): string {
  return `${ts.numerator}/${ts.denominator}`;
}

export function computeAutoLatencyMs(baseLatencySec?: number, outputLatencySec?: number): number {
  const base =
    typeof baseLatencySec === 'number' && Number.isFinite(baseLatencySec) && baseLatencySec > 0
      ? baseLatencySec
      : 0;
  const output =
    typeof outputLatencySec === 'number' &&
    Number.isFinite(outputLatencySec) &&
    outputLatencySec > 0
      ? outputLatencySec
      : 0;
  return Math.round((base + output) * 1000 * 10) / 10;
}

export function classifyBeatAccent(
  beatInBar: number,
  subdivisionIndex: number,
  timeSignature: TimeSignature,
): BeatAccent {
  if (subdivisionIndex > 0) {
    return 'subdivision';
  }
  if (beatInBar === 1) {
    return 'downbeat';
  }
  if (timeSignature.numerator === 6 && timeSignature.denominator === 8 && beatInBar === 4) {
    return 'secondary';
  }
  return 'beat';
}

interface TempoSegment {
  readonly startPerfMs: number;
  readonly startBeat: number;
  readonly bpm: number;
}

/**
 * Pure piecewise-linear tempo timeline.
 * Preserves exact beat phase across live BPM changes so hits recorded before a tempo
 * change still resolve against the BPM that was active when they occurred.
 */
export class BeatTimeline {
  private segments: TempoSegment[] = [];
  private running = false;
  private bpm: number = DEFAULT_BPM;
  private timeSignature: TimeSignature = DEFAULT_TIME_SIGNATURE;

  start(startPerfMs: number, bpm: number, timeSignature: TimeSignature): void {
    this.bpm = clampBpm(bpm);
    this.timeSignature = timeSignature;
    this.segments = [{ startPerfMs, startBeat: 0, bpm: this.bpm }];
    this.running = true;
  }

  stop(): void {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  getBpm(): number {
    return this.bpm;
  }

  getTimeSignature(): TimeSignature {
    return this.timeSignature;
  }

  setTimeSignature(ts: TimeSignature): void {
    this.timeSignature = ts;
  }

  setBpm(changePerfMs: number, newBpm: number): void {
    const clamped = clampBpm(newBpm);
    this.bpm = clamped;
    if (!this.running || this.segments.length === 0) {
      return;
    }
    const last = this.segments[this.segments.length - 1];
    if (!last) {
      return;
    }
    if (changePerfMs <= last.startPerfMs) {
      this.segments[this.segments.length - 1] = {
        startPerfMs: last.startPerfMs,
        startBeat: last.startBeat,
        bpm: clamped,
      };
      return;
    }
    const beatAtChange = last.startBeat + ((changePerfMs - last.startPerfMs) / 60000) * last.bpm;
    this.segments.push({
      startPerfMs: changePerfMs,
      startBeat: beatAtChange,
      bpm: clamped,
    });
  }

  getBeatAtTimestamp(tsMs: number, manualOffsetMs = 0): BeatSnapshot {
    const effectiveTs = tsMs - manualOffsetMs;
    const numerator = this.timeSignature.numerator;

    if (this.segments.length === 0) {
      return {
        isRunning: this.running,
        beatPosition: 0,
        barIndex: 0,
        beatInBar: 1,
        bpm: this.bpm,
        beatDurationMs: bpmToBeatDurationMs(this.bpm),
        timeSignature: this.timeSignature,
      };
    }

    // Find the last segment starting at or before `effectiveTs` (fallback to segment 0 for pre-start hits).
    let active = this.segments[0]!;
    for (let i = this.segments.length - 1; i >= 0; i -= 1) {
      const seg = this.segments[i];
      if (seg && seg.startPerfMs <= effectiveTs) {
        active = seg;
        break;
      }
    }

    const beatPosition =
      active.startBeat + ((effectiveTs - active.startPerfMs) / 60000) * active.bpm;
    const barIndex = Math.floor(beatPosition / numerator);
    const rawBeatInBar = beatPosition - barIndex * numerator;
    const beatInBar = rawBeatInBar + 1;

    return {
      isRunning: this.running,
      beatPosition,
      barIndex,
      beatInBar,
      bpm: active.bpm,
      beatDurationMs: 60000 / active.bpm,
      timeSignature: this.timeSignature,
    };
  }

  getPerfTimeForBeat(beatIndex: number): number {
    if (this.segments.length === 0) {
      return 0;
    }
    let active = this.segments[0]!;
    for (let i = this.segments.length - 1; i >= 0; i -= 1) {
      const seg = this.segments[i];
      if (seg && seg.startBeat <= beatIndex) {
        active = seg;
        break;
      }
    }
    return active.startPerfMs + ((beatIndex - active.startBeat) / active.bpm) * 60000;
  }
}

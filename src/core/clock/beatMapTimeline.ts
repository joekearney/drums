import { classifyBeatAccent } from './beatTimeline';
import type { BeatMapTimeSignature, BeatMapV1 } from './beatMapTypes';
import type { BeatAccent, BeatSnapshot, TimeSignature } from './types';

export const MIN_PLAYBACK_RATE = 0.5;
export const MAX_PLAYBACK_RATE = 1.25;

const MIN_BEAT_INTERVAL_SEC = 0.05;

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, Math.round(rate * 1000) / 1000));
}

/**
 * Compute the unscaled track start time (possibly negative) so playback begins
 * `countInBars` bars before `targetTrackSec`.
 */
export function computeCountInStartSec(
  timeline: BeatMapTimeline,
  targetTrackSec: number,
  countInBars: 0 | 1 | 2,
): number {
  const safeTarget = Math.max(0, Number.isFinite(targetTrackSec) ? targetTrackSec : 0);
  if (countInBars <= 0) {
    return safeTarget;
  }
  const targetBeat = timeline.getBeatAtTimeSec(safeTarget);
  const barIdx = timeline.getBarIndexForBeat(targetBeat);
  const beatsInBar = Math.max(1, timeline.getBeatsInBar(barIdx));
  return timeline.getTimeSecForBeat(targetBeat - countInBars * beatsInBar);
}

function toSafeTimeSignature(numerator: number, denominator: 4 | 8): TimeSignature {
  const safeNum: 3 | 4 | 5 | 6 =
    numerator === 3 || numerator === 4 || numerator === 5 || numerator === 6 ? numerator : 4;
  return { numerator: safeNum, denominator };
}

/**
 * Pure variable-tempo, variable-meter timeline backed by a `BeatMapV1`.
 *
 * Implements structural `BeatTimeMap` and `BeatMeterMap` compatibility (without importing
 * from `src/core/timing`) with:
 * - O(1) sequential cursor + O(log M) binary search beat↔time lookup
 * - Synthetic negative count-in beats before `beats[0]` at opening beat duration
 * - Linear tail extrapolation past `beats[last]` at closing beat duration
 * - `playbackRate` scaling (0.5x–1.25x) for real-time timing error math
 * - Cumulative bar tables supporting mid-song meter changes
 */
export class BeatMapTimeline {
  private readonly beatMap: BeatMapV1;
  private readonly beatTimesSec: Float64Array;
  private readonly openingBeatSec: number;
  private readonly closingBeatSec: number;
  private readonly barStartBeats: number[];
  private readonly barBeatCounts: number[];
  private readonly barTimeSignatures: TimeSignature[];
  private readonly firstBarBeatCount: number;
  private readonly lastBarBeatCount: number;
  private readonly firstTimeSignature: TimeSignature;
  private readonly lastTimeSignature: TimeSignature;
  private playbackRate: number;
  private lastTimeIdx = 0;

  constructor(beatMap: BeatMapV1, playbackRate = 1) {
    this.beatMap = beatMap;
    this.playbackRate = clampPlaybackRate(playbackRate);

    const offsetSec = Number.isFinite(beatMap.globalOffsetMs) ? beatMap.globalOffsetMs / 1000 : 0;
    const rawBeats = beatMap.beats;
    const n = rawBeats.length;

    const times = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = (rawBeats[i]?.timeSec ?? 0) + offsetSec;
      times[i] =
        i > 0 && t <= (times[i - 1] ?? 0) ? (times[i - 1] ?? 0) + MIN_BEAT_INTERVAL_SEC : t;
    }
    this.beatTimesSec = times;

    const fallbackBeatSec =
      beatMap.gridInfo.medianBpm > 0 && Number.isFinite(beatMap.gridInfo.medianBpm)
        ? 60 / beatMap.gridInfo.medianBpm
        : 0.5;
    this.openingBeatSec =
      n >= 2 ? Math.max(MIN_BEAT_INTERVAL_SEC, (times[1] ?? 0) - (times[0] ?? 0)) : fallbackBeatSec;
    this.closingBeatSec =
      n >= 2
        ? Math.max(MIN_BEAT_INTERVAL_SEC, (times[n - 1] ?? 0) - (times[n - 2] ?? 0))
        : fallbackBeatSec;

    // Build cumulative bar table from sorted timeSignatures entries.
    const defaultMeterNum = Math.max(1, Math.round(beatMap.downbeatInfo.meter || 4));
    const defaultDen: 4 | 8 =
      defaultMeterNum === 6 || defaultMeterNum === 7 || defaultMeterNum === 12 ? 8 : 4;
    const sortedTs: BeatMapTimeSignature[] =
      beatMap.timeSignatures.length > 0
        ? [...beatMap.timeSignatures].sort((a, b) => a.startBeatIndex - b.startBeatIndex)
        : [{ startBeatIndex: 0, numerator: defaultMeterNum, denominator: defaultDen }];

    const barStarts: number[] = [];
    const barCounts: number[] = [];
    const barTss: TimeSignature[] = [];

    let curBeat = 0;
    let tsIdx = 0;
    let curNum = Math.max(1, Math.round(sortedTs[0]?.numerator ?? defaultMeterNum));
    let curDen: 4 | 8 = sortedTs[0]?.denominator ?? defaultDen;

    const maxBeat = Math.max(n, curNum);
    while (curBeat < maxBeat) {
      while (tsIdx + 1 < sortedTs.length) {
        const nextTs = sortedTs[tsIdx + 1];
        if (nextTs && nextTs.startBeatIndex <= curBeat) {
          tsIdx += 1;
          curNum = Math.max(1, Math.round(nextTs.numerator));
          curDen = nextTs.denominator;
        } else {
          break;
        }
      }
      barStarts.push(curBeat);
      barCounts.push(curNum);
      barTss.push(toSafeTimeSignature(curNum, curDen));
      curBeat += curNum;
    }

    this.barStartBeats = barStarts;
    this.barBeatCounts = barCounts;
    this.barTimeSignatures = barTss;
    this.firstBarBeatCount = barCounts[0] ?? defaultMeterNum;
    this.lastBarBeatCount = barCounts[barCounts.length - 1] ?? defaultMeterNum;
    this.firstTimeSignature = barTss[0] ?? toSafeTimeSignature(defaultMeterNum, defaultDen);
    this.lastTimeSignature =
      barTss[barTss.length - 1] ?? toSafeTimeSignature(defaultMeterNum, defaultDen);
  }

  getBeatMap(): BeatMapV1 {
    return this.beatMap;
  }

  getBeatCount(): number {
    return this.beatTimesSec.length;
  }

  getBarCount(): number {
    return this.barStartBeats.length;
  }

  getDurationSec(): number {
    return this.beatMap.durationSec;
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  setPlaybackRate(rate: number): void {
    this.playbackRate = clampPlaybackRate(rate);
  }

  /** Piecewise-linear beat position for an unscaled song timestamp (`trackTimeSec`). */
  getBeatAtTimeSec(trackTimeSec: number): number {
    const times = this.beatTimesSec;
    const n = times.length;
    if (n === 0) {
      return trackTimeSec / this.openingBeatSec;
    }

    const first = times[0] ?? 0;
    if (trackTimeSec <= first) {
      return (trackTimeSec - first) / this.openingBeatSec;
    }

    const last = times[n - 1] ?? first;
    if (trackTimeSec >= last) {
      return n - 1 + (trackTimeSec - last) / this.closingBeatSec;
    }

    // Fast O(1) sequential cursor check before O(log M) binary search.
    let i = this.lastTimeIdx;
    if (i >= n - 1) i = n - 2;
    if (i < 0) i = 0;

    if (!((times[i] ?? 0) <= trackTimeSec && trackTimeSec <= (times[i + 1] ?? last))) {
      if (i + 2 < n && (times[i + 1] ?? 0) <= trackTimeSec && trackTimeSec <= (times[i + 2] ?? last)) {
        i += 1;
      } else {
        let lo = 0;
        let hi = n - 2;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if ((times[mid + 1] ?? last) < trackTimeSec) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        i = lo;
      }
      this.lastTimeIdx = i;
    }

    const t0 = times[i] ?? 0;
    const t1 = times[i + 1] ?? t0 + this.closingBeatSec;
    const span = t1 - t0;
    if (span <= 0) return i;
    return i + (trackTimeSec - t0) / span;
  }

  /** Exact inverse of `getBeatAtTimeSec`, returning unscaled song time in seconds. */
  getTimeSecForBeat(beatPosition: number): number {
    const times = this.beatTimesSec;
    const n = times.length;
    if (n === 0) {
      return beatPosition * this.openingBeatSec;
    }
    const first = times[0] ?? 0;
    if (beatPosition <= 0) {
      return first + beatPosition * this.openingBeatSec;
    }
    if (beatPosition >= n - 1) {
      const last = times[n - 1] ?? first;
      return last + (beatPosition - (n - 1)) * this.closingBeatSec;
    }
    const idx = Math.floor(beatPosition);
    const frac = beatPosition - idx;
    const t0 = times[idx] ?? first;
    const t1 = times[idx + 1] ?? t0 + this.closingBeatSec;
    return t0 + frac * (t1 - t0);
  }

  /** Unscaled duration (seconds) of the beat interval containing `beatPosition`. */
  private getBeatDurationSecAt(beatPosition: number): number {
    const times = this.beatTimesSec;
    const n = times.length;
    if (n < 2) {
      return this.openingBeatSec;
    }
    if (beatPosition < 0) {
      return this.openingBeatSec;
    }
    if (beatPosition >= n - 1) {
      return this.closingBeatSec;
    }
    const idx = Math.floor(beatPosition);
    const t0 = times[idx] ?? 0;
    const t1 = times[idx + 1] ?? t0 + this.closingBeatSec;
    return Math.max(MIN_BEAT_INTERVAL_SEC, t1 - t0);
  }

  // ---- Structural BeatTimeMap methods (playbackRate-scaled real-time ms) ----

  getTimeMsForBeat(beatPosition: number): number {
    return (this.getTimeSecForBeat(beatPosition) / this.playbackRate) * 1000;
  }

  getBeatDurationMsAtBeat(beatPosition: number): number {
    return (this.getBeatDurationSecAt(beatPosition) / this.playbackRate) * 1000;
  }

  getBpmAtBeat(beatPosition: number): number {
    return (60 / this.getBeatDurationSecAt(beatPosition)) * this.playbackRate;
  }

  // ---- Structural BeatMeterMap methods ----

  getBarIndexForBeat(beatPosition: number): number {
    if (beatPosition < 0) {
      return Math.floor(beatPosition / this.firstBarBeatCount);
    }
    const starts = this.barStartBeats;
    const n = starts.length;
    if (n === 0) {
      return Math.floor(beatPosition / this.firstBarBeatCount);
    }
    const lastStart = starts[n - 1] ?? 0;
    const lastEnd = lastStart + this.lastBarBeatCount;
    if (beatPosition >= lastEnd) {
      return n - 1 + Math.floor((beatPosition - lastStart) / this.lastBarBeatCount);
    }
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= beatPosition) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  getBarStartBeat(barIndex: number): number {
    const idx = Math.floor(barIndex);
    if (idx < 0) {
      return idx * this.firstBarBeatCount;
    }
    const n = this.barStartBeats.length;
    if (n === 0) {
      return idx * this.firstBarBeatCount;
    }
    if (idx < n) {
      return this.barStartBeats[idx] ?? 0;
    }
    const lastStart = this.barStartBeats[n - 1] ?? 0;
    return lastStart + (idx - (n - 1)) * this.lastBarBeatCount;
  }

  getBeatsInBar(barIndex: number): number {
    const idx = Math.floor(barIndex);
    if (idx < 0) return this.firstBarBeatCount;
    if (idx < this.barBeatCounts.length) {
      return this.barBeatCounts[idx] ?? this.firstBarBeatCount;
    }
    return this.lastBarBeatCount;
  }

  getTimeSignatureForBar(barIndex: number): TimeSignature {
    const idx = Math.floor(barIndex);
    if (idx < 0) return this.firstTimeSignature;
    if (idx < this.barTimeSignatures.length) {
      return this.barTimeSignatures[idx] ?? this.firstTimeSignature;
    }
    return this.lastTimeSignature;
  }

  /** 1-indexed continuous beat position within its bar (e.g. `1.0 .. < beatsInBar + 1`). */
  getBeatInBar(beatPosition: number): number {
    const barIndex = this.getBarIndexForBeat(beatPosition);
    const barStart = this.getBarStartBeat(barIndex);
    return beatPosition - barStart + 1;
  }

  getSnapshotAtTrackTimeSec(trackTimeSec: number, isRunning = true): BeatSnapshot {
    const beatPosition = this.getBeatAtTimeSec(trackTimeSec);
    const barIndex = this.getBarIndexForBeat(beatPosition);
    const beatInBar = this.getBeatInBar(beatPosition);
    const bpm = this.getBpmAtBeat(beatPosition);
    const beatDurationMs = this.getBeatDurationMsAtBeat(beatPosition);
    const timeSignature = this.getTimeSignatureForBar(barIndex);
    const firstBeatSec = this.beatTimesSec[0] ?? 0;

    return {
      isRunning,
      beatPosition,
      barIndex,
      beatInBar,
      bpm,
      beatDurationMs,
      timeSignature,
      trackTimeSec,
      isCountIn: trackTimeSec < firstBeatSec,
    };
  }

  getAccentForBeatIndex(beatIndex: number, subdivisionIndex = 0): BeatAccent {
    if (subdivisionIndex > 0) {
      return 'subdivision';
    }
    const beat = this.beatMap.beats[beatIndex];
    if (beat) {
      if (beat.isDownbeat) return 'downbeat';
      const ts = this.getTimeSignatureForBar(beat.barIndex);
      return classifyBeatAccent(beat.beatInBar + 1, 0, ts);
    }
    const barIndex = this.getBarIndexForBeat(beatIndex);
    const beatInBar = beatIndex - this.getBarStartBeat(barIndex) + 1;
    return classifyBeatAccent(beatInBar, 0, this.getTimeSignatureForBar(barIndex));
  }
}

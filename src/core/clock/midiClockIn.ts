import type { MidiEvent, MidiTransport } from '../midi';
import {
  BeatTimeline,
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  bpmToBeatDurationMs,
  clampBpm,
  classifyBeatAccent,
} from './beatTimeline';
import { MIDI_CLOCK_PPQN } from './midiClockOut';
import type {
  BeatEvent,
  BeatListener,
  BeatSnapshot,
  BpmChangeListener,
  ClickSubdivision,
  ClockDiagnostics,
  ClockMode,
  ClockSource,
  ClockState,
  ClockStateListener,
  MidiClockInStatus,
  TimeSignature,
} from './types';

const MIN_TICK_INTERVAL_MS = 5;
const MAX_TICK_INTERVAL_MS = 120;
const OLS_WINDOW_SIZE = 25;
const SHORT_WINDOW_TICKS = 7;
const TEMPO_JUMP_THRESHOLD = 0.04;
const CLOCK_TIMEOUT_MS = 500;

interface TickFit {
  readonly slopeMsPerTick: number;
  readonly fittedLatestTsMs: number;
  readonly bpm: number;
}

/**
 * Ordinary least-squares linear fit of tick arrival timestamps vs. tick index.
 * Shifts timestamps relative to `timestamps[0]` to avoid floating-point cancellation
 * at large `performance.now()` values.
 */
function fitTickWindow(timestamps: readonly number[]): TickFit | null {
  const n = timestamps.length;
  if (n < 2) {
    return null;
  }
  const t0 = timestamps[0];
  if (t0 === undefined) {
    return null;
  }
  const meanX = (n - 1) / 2;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    const t = timestamps[i];
    if (t === undefined) {
      return null;
    }
    sumY += t - t0;
  }
  const meanY = sumY / n;

  let cov = 0;
  let varX = 0;
  for (let i = 0; i < n; i += 1) {
    const t = timestamps[i];
    if (t === undefined) {
      return null;
    }
    const dx = i - meanX;
    const dy = t - t0 - meanY;
    cov += dx * dy;
    varX += dx * dx;
  }
  if (varX === 0) {
    return null;
  }
  const slope = cov / varX;
  if (slope <= 0 || !Number.isFinite(slope)) {
    return null;
  }

  const fittedLatestTsMs = t0 + meanY + slope * (n - 1 - meanX);
  const bpm = 60000 / (MIDI_CLOCK_PPQN * slope);
  return { slopeMsPerTick: slope, fittedLatestTsMs, bpm };
}

export interface MidiClockInOptions {
  readonly transport: MidiTransport;
  readonly bpm?: number;
  readonly timeSignature?: TimeSignature;
  readonly subdivision?: ClickSubdivision;
  readonly accentDownbeat?: boolean;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly manualOffsetMs?: number;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

/**
 * Strict standard MIDI 1.0 Clock follower (`0xFA` Start + 24 PPQN `0xF8` Timing Clock + `0xFC` Stop).
 *
 * When free-running `0xF8` ticks arrive without a preceding `0xFA` Start (as on the Roland V51
 * in `INTERNAL` mode with `Sync Out = ON`), exposes live measured BPM only and never guesses
 * Beat 1 / beat phase or enables timing quantization.
 */
export class MidiClockIn implements ClockSource {
  readonly mode: ClockMode = 'midi-clock-in';

  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly timeline = new BeatTimeline();
  private readonly unsubscribeEvents: () => void;

  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  private armedByStart = false;
  private bootstrappingInitialBpm = false;
  private externalSyncStatus: MidiClockInStatus = 'idle';
  private detectedBpm: number | null = null;
  private tickTimestamps: number[] = [];
  private tickIndexSinceStart = 0;
  private startAnchorMs = 0;
  private lastStartPerfMs: number | null = null;

  private bpm: number;
  private timeSignature: TimeSignature;
  private subdivision: ClickSubdivision;
  private accentDownbeat: boolean;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private currentBar = 1;
  private currentBeatInBar = 1;

  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();

  constructor(options: MidiClockInOptions) {
    this.now = options.now ?? (() => performance.now());
    this.timeoutMs = options.timeoutMs ?? CLOCK_TIMEOUT_MS;
    this.bpm = clampBpm(options.bpm ?? DEFAULT_BPM);
    this.timeSignature = options.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this.subdivision = options.subdivision ?? 1;
    this.accentDownbeat = options.accentDownbeat ?? false;
    this.volume = Math.max(0, Math.min(1, options.volume ?? 0.8));
    this.muted = options.muted ?? false;
    this.manualOffsetMs = options.manualOffsetMs ?? 0;

    this.unsubscribeEvents = options.transport.subscribeEvents((event) => {
      this.handleMidiEvent(event);
    });
  }

  start(): void {
    // External MIDI master controls start via `0xFA`.
  }

  stop(): void {
    this.armedByStart = false;
    this.bootstrappingInitialBpm = false;
    if (this.isRunning) {
      this.isRunning = false;
      this.timeline.stop();
      this.currentBar = 1;
      this.currentBeatInBar = 1;
      this.externalSyncStatus = this.tickTimestamps.length > 0 ? 'free-running' : 'idle';
      this.notifyState();
    }
  }

  dispose(): void {
    this.clearTimeoutTimer();
    this.unsubscribeEvents();
    this.armedByStart = false;
    this.bootstrappingInitialBpm = false;
    this.isRunning = false;
    this.timeline.stop();
  }

  setBpm(bpm: number): void {
    if (this.externalSyncStatus !== 'idle') {
      return;
    }
    const clamped = clampBpm(bpm);
    if (clamped === this.bpm) {
      return;
    }
    this.bpm = clamped;
    for (const listener of this.bpmListeners) {
      listener(clamped);
    }
    this.notifyState();
  }

  setTimeSignature(ts: TimeSignature): void {
    this.timeSignature = ts;
    this.timeline.setTimeSignature(ts);
    this.notifyState();
  }

  setSubdivision(subdivision: ClickSubdivision): void {
    if (this.subdivision === subdivision) {
      return;
    }
    this.subdivision = subdivision;
    this.notifyState();
  }

  setAccentDownbeat(enabled: boolean): void {
    if (this.accentDownbeat === enabled) {
      return;
    }
    this.accentDownbeat = enabled;
    this.notifyState();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.notifyState();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.notifyState();
  }

  setManualOffsetMs(offsetMs: number): void {
    this.manualOffsetMs = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    this.notifyState();
  }

  getBeatAtTimestamp(tsMs: number): BeatSnapshot {
    if (!this.isRunning) {
      return {
        isRunning: false,
        beatPosition: 0,
        barIndex: 0,
        beatInBar: 1,
        bpm: this.bpm,
        beatDurationMs: bpmToBeatDurationMs(this.bpm),
        timeSignature: this.timeSignature,
      };
    }
    return this.timeline.getBeatAtTimestamp(tsMs, this.manualOffsetMs);
  }

  getDiagnostics(): ClockDiagnostics {
    return {
      mode: this.mode,
      contextState: this.externalSyncStatus,
      sampleRate: null,
      currentTimeSec: null,
      baseLatencyMs: null,
      outputLatencyMs: null,
      autoLatencyMs: 0,
      manualOffsetMs: this.manualOffsetMs,
      sinkId: '',
      midiOutputId: null,
      resolvedMidiOutputName: null,
      externalSyncStatus: this.externalSyncStatus,
      detectedBpm: this.detectedBpm,
      perfNowMs: Math.round(this.now() * 100) / 100,
      outputTimestampContextTimeSec: null,
      outputTimestampPerfTimeMs: null,
      timelineStartPerfMs:
        this.lastStartPerfMs !== null ? Math.round(this.lastStartPerfMs * 100) / 100 : null,
      startAudioTimeSec: null,
      startAnchorDriftMs: null,
    };
  }

  getState(): ClockState {
    return {
      mode: this.mode,
      isRunning: this.isRunning,
      bpm: this.bpm,
      timeSignature: this.timeSignature,
      subdivision: this.subdivision,
      accentDownbeat: this.accentDownbeat,
      volume: this.volume,
      muted: this.muted,
      manualOffsetMs: this.manualOffsetMs,
      autoLatencyMs: 0,
      sinkId: '',
      supportsSetSinkId: false,
      midiOutputId: '',
      resolvedMidiOutputName: null,
      externalSyncStatus: this.externalSyncStatus,
      detectedBpm: this.detectedBpm,
      currentBar: this.currentBar,
      currentBeatInBar: this.currentBeatInBar,
    };
  }

  onBeat(listener: BeatListener): () => void {
    this.beatListeners.add(listener);
    return () => {
      this.beatListeners.delete(listener);
    };
  }

  onBpmChange(listener: BpmChangeListener): () => void {
    this.bpmListeners.add(listener);
    return () => {
      this.bpmListeners.delete(listener);
    };
  }

  onStateChange(listener: ClockStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private handleMidiEvent(event: MidiEvent): void {
    if (event.type === 'transport') {
      if (event.action === 'start') {
        if (this.isRunning) {
          this.isRunning = false;
          this.timeline.stop();
          this.currentBar = 1;
          this.currentBeatInBar = 1;
          this.notifyState();
        }
        this.armedByStart = true;
        this.tickIndexSinceStart = 0;
        return;
      }

      if (event.action === 'stop') {
        this.armedByStart = false;
        this.bootstrappingInitialBpm = false;
        if (this.isRunning) {
          this.isRunning = false;
          this.timeline.stop();
          this.currentBar = 1;
          this.currentBeatInBar = 1;
          this.externalSyncStatus = 'idle';
          this.notifyState();
        }
        return;
      }

      // Strictly ignore `continue` (0xFB) — never guess beat phase.
      return;
    }

    if (event.type !== 'clock-tick') {
      return;
    }

    const tsMs = event.timestampMs;
    this.resetTimeoutTimer();

    if (this.armedByStart) {
      this.armedByStart = false;
      const lastTick = this.tickTimestamps[this.tickTimestamps.length - 1];
      if (
        lastTick !== undefined &&
        tsMs - lastTick >= MIN_TICK_INTERVAL_MS &&
        tsMs - lastTick <= MAX_TICK_INTERVAL_MS
      ) {
        this.tickTimestamps.push(tsMs);
        if (this.tickTimestamps.length > OLS_WINDOW_SIZE) {
          this.tickTimestamps.shift();
        }
      } else {
        this.tickTimestamps = [tsMs];
      }

      const hadWarmBpm = this.detectedBpm !== null;
      const startBpm = this.detectedBpm ?? this.bpm;
      this.bootstrappingInitialBpm = !hadWarmBpm;
      this.startAnchorMs = tsMs;
      this.lastStartPerfMs = tsMs;
      this.tickIndexSinceStart = 0;
      this.timeline.start(tsMs, startBpm, this.timeSignature);
      this.isRunning = true;
      this.externalSyncStatus = 'locked';
      this.currentBar = 1;
      this.currentBeatInBar = 1;

      this.emitBeat({
        beatIndex: 0,
        barIndex: 0,
        beatInBar: 1,
        subdivisionIndex: 0,
        subdivision: 1,
        accent: classifyBeatAccent(1, 0, this.timeSignature),
        bpm: this.bpm,
        audiblePerfTimeMs: tsMs + this.manualOffsetMs,
      });
      this.notifyState();
      return;
    }

    const lastTick = this.tickTimestamps[this.tickTimestamps.length - 1];
    if (lastTick !== undefined && tsMs - lastTick < MIN_TICK_INTERVAL_MS) {
      return;
    }

    if (lastTick !== undefined && tsMs - lastTick > MAX_TICK_INTERVAL_MS) {
      this.tickTimestamps = [tsMs];
    } else {
      this.tickTimestamps.push(tsMs);
      if (this.tickTimestamps.length > OLS_WINDOW_SIZE) {
        this.tickTimestamps.shift();
      }
    }

    let jumpedTempo = false;
    if (this.tickTimestamps.length >= SHORT_WINDOW_TICKS + 4) {
      const fullFit = fitTickWindow(this.tickTimestamps);
      const shortFit = fitTickWindow(this.tickTimestamps.slice(-SHORT_WINDOW_TICKS));
      if (
        fullFit !== null &&
        shortFit !== null &&
        Math.abs(shortFit.bpm - fullFit.bpm) / fullFit.bpm > TEMPO_JUMP_THRESHOLD
      ) {
        this.tickTimestamps = this.tickTimestamps.slice(-SHORT_WINDOW_TICKS);
        jumpedTempo = true;
      }
    }

    const fit = fitTickWindow(this.tickTimestamps);
    const prevDetectedBpm = this.detectedBpm;
    const prevStatus = this.externalSyncStatus;

    if (fit !== null) {
      const clampedDetected = clampBpm(fit.bpm);
      this.detectedBpm = clampedDetected;
      if (clampedDetected !== this.bpm) {
        this.bpm = clampedDetected;
        for (const listener of this.bpmListeners) {
          listener(clampedDetected);
        }
      }
    }

    if (!this.isRunning) {
      this.externalSyncStatus = 'free-running';
      if (this.externalSyncStatus !== prevStatus || this.detectedBpm !== prevDetectedBpm) {
        this.notifyState();
      }
      return;
    }

    // Locked mode: track tick index, keep BeatTimeline phase-locked, and emit BeatEvents.
    this.tickIndexSinceStart += 1;
    const tickBeat = this.tickIndexSinceStart / MIDI_CLOCK_PPQN;

    if (fit !== null) {
      if (this.bootstrappingInitialBpm && this.tickIndexSinceStart <= 12) {
        this.timeline.setBpm(this.startAnchorMs, clampBpm(fit.bpm));
        if (this.tickIndexSinceStart >= 12) {
          this.bootstrappingInitialBpm = false;
        }
      } else if (jumpedTempo || this.tickIndexSinceStart % 6 === 0) {
        this.bootstrappingInitialBpm = false;
        const predictedTs = this.timeline.getPerfTimeForBeat(tickBeat);
        const phaseErrorMs = fit.fittedLatestTsMs - predictedTs;
        const nominalBeatMs = 60000 / fit.bpm;
        const clampedErr = Math.max(
          -0.2 * nominalBeatMs,
          Math.min(0.2 * nominalBeatMs, phaseErrorMs),
        );
        const correctedBpm = clampBpm(60000 / (nominalBeatMs + clampedErr));
        if (
          Math.abs(correctedBpm - this.timeline.getBpm()) >= 0.1 &&
          (jumpedTempo ||
            Math.abs(fit.bpm - this.timeline.getBpm()) >= 0.15 ||
            Math.abs(phaseErrorMs) >= 0.5)
        ) {
          this.timeline.setBpm(fit.fittedLatestTsMs, correctedBpm);
        }
      }
    }

    let beatChanged = false;
    if (this.tickIndexSinceStart % MIDI_CLOCK_PPQN === 0) {
      const beatIndex = this.tickIndexSinceStart / MIDI_CLOCK_PPQN;
      const numerator = this.timeSignature.numerator;
      const barIndex = Math.floor(beatIndex / numerator);
      const beatInBar = (beatIndex % numerator) + 1;
      this.currentBar = barIndex + 1;
      this.currentBeatInBar = beatInBar;
      beatChanged = true;

      this.emitBeat({
        beatIndex,
        barIndex,
        beatInBar,
        subdivisionIndex: 0,
        subdivision: 1,
        accent: classifyBeatAccent(beatInBar, 0, this.timeSignature),
        bpm: this.bpm,
        audiblePerfTimeMs: tsMs + this.manualOffsetMs,
      });
    }

    if (
      beatChanged ||
      this.externalSyncStatus !== prevStatus ||
      this.detectedBpm !== prevDetectedBpm
    ) {
      this.notifyState();
    }
  }

  private handleClockTimeout(): void {
    this.timeoutTimer = null;
    this.tickTimestamps = [];
    this.detectedBpm = null;
    this.armedByStart = false;
    this.bootstrappingInitialBpm = false;

    if (this.isRunning) {
      this.isRunning = false;
      this.timeline.stop();
      this.currentBar = 1;
      this.currentBeatInBar = 1;
    }

    if (this.externalSyncStatus !== 'idle') {
      this.externalSyncStatus = 'idle';
    }
    this.notifyState();
  }

  private resetTimeoutTimer(): void {
    this.clearTimeoutTimer();
    this.timeoutTimer = setTimeout(() => {
      this.handleClockTimeout();
    }, this.timeoutMs);
  }

  private clearTimeoutTimer(): void {
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private emitBeat(event: BeatEvent): void {
    for (const listener of this.beatListeners) {
      listener(event);
    }
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

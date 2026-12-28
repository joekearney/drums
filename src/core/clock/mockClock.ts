import {
  BeatTimeline,
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  classifyBeatAccent,
} from './beatTimeline';
import type {
  BeatEvent,
  BeatListener,
  BeatSnapshot,
  BpmChangeListener,
  ClickSubdivision,
  ClockMode,
  ClockSource,
  ClockState,
  ClockStateListener,
  TimeSignature,
} from './types';

export interface MockClockOptions {
  readonly mode?: ClockMode;
  readonly bpm?: number;
  readonly timeSignature?: TimeSignature;
  readonly subdivision?: ClickSubdivision;
  readonly accentDownbeat?: boolean;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly manualOffsetMs?: number;
  readonly autoLatencyMs?: number;
  readonly startPerfMs?: number;
}

/**
 * Deterministic `ClockSource` backed by `BeatTimeline` for unit tests and simulations.
 */
export class MockClock implements ClockSource {
  private readonly mode: ClockMode;
  private readonly timeline = new BeatTimeline();
  private bpm: number;
  private timeSignature: TimeSignature;
  private subdivision: ClickSubdivision;
  private accentDownbeat: boolean;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private readonly autoLatencyMs: number;
  private isRunning = false;
  private currentBar = 1;
  private currentBeatInBar = 1;
  private defaultStartPerfMs: number;

  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();

  constructor(options?: MockClockOptions) {
    this.mode = options?.mode ?? 'web-audio';
    this.bpm = clampBpm(options?.bpm ?? DEFAULT_BPM);
    this.timeSignature = options?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this.subdivision = options?.subdivision ?? 1;
    this.accentDownbeat = options?.accentDownbeat ?? false;
    this.volume = Math.max(0, Math.min(1, options?.volume ?? 0.8));
    this.muted = options?.muted ?? false;
    this.manualOffsetMs = options?.manualOffsetMs ?? 0;
    this.autoLatencyMs = options?.autoLatencyMs ?? 0;
    this.defaultStartPerfMs = options?.startPerfMs ?? 0;
  }

  start(startPerfMs = this.defaultStartPerfMs): void {
    this.isRunning = true;
    this.defaultStartPerfMs = startPerfMs;
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.timeline.start(startPerfMs, this.bpm, this.timeSignature);
    this.notifyState();
  }

  stop(): void {
    this.isRunning = false;
    this.timeline.stop();
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.notifyState();
  }

  setBpm(bpm: number, changePerfMs?: number): void {
    const clamped = clampBpm(bpm);
    this.bpm = clamped;
    this.timeline.setBpm(changePerfMs ?? this.defaultStartPerfMs, clamped);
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
    this.subdivision = subdivision;
    this.notifyState();
  }

  setAccentDownbeat(enabled: boolean): void {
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
    this.manualOffsetMs = offsetMs;
    this.notifyState();
  }

  emitBeat(beatIndex: number, subdivisionIndex = 0): BeatEvent {
    const numerator = this.timeSignature.numerator;
    const barIndex = Math.floor(beatIndex / numerator);
    const beatInBar = (beatIndex % numerator) + 1;
    const audiblePerfTimeMs =
      this.timeline.getPerfTimeForBeat(beatIndex + subdivisionIndex / this.subdivision) +
      this.manualOffsetMs;
    const event: BeatEvent = {
      beatIndex,
      barIndex,
      beatInBar,
      subdivisionIndex,
      subdivision: this.subdivision,
      accent: classifyBeatAccent(beatInBar, subdivisionIndex, this.timeSignature),
      bpm: this.bpm,
      audiblePerfTimeMs,
    };
    if (subdivisionIndex === 0) {
      this.currentBar = barIndex + 1;
      this.currentBeatInBar = beatInBar;
    }
    for (const listener of this.beatListeners) {
      listener(event);
    }
    this.notifyState();
    return event;
  }

  getBeatAtTimestamp(tsMs: number): BeatSnapshot {
    return this.timeline.getBeatAtTimestamp(tsMs, this.manualOffsetMs);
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
      autoLatencyMs: this.autoLatencyMs,
      sinkId: '',
      supportsSetSinkId: false,
      midiOutputId: '',
      resolvedMidiOutputName: null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      currentBar: this.currentBar,
      currentBeatInBar: this.currentBeatInBar,
    };
  }

  dispose(): void {
    this.stop();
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

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

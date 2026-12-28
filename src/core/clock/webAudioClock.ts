import {
  BeatTimeline,
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  classifyBeatAccent,
  computeAutoLatencyMs,
} from './beatTimeline';
import type {
  BeatAccent,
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

const LOOKAHEAD_INTERVAL_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.1;
const START_LEAD_SEC = 0.05;

interface AudioContextWithExtensions extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

export interface WebAudioClockOptions {
  readonly bpm?: number;
  readonly timeSignature?: TimeSignature;
  readonly subdivision?: ClickSubdivision;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly manualOffsetMs?: number;
  readonly sinkId?: string;
}

function detectSupportsSetSinkId(): boolean {
  if (typeof AudioContext === 'undefined') {
    return false;
  }
  return 'setSinkId' in AudioContext.prototype;
}

const CLICK_VOICES: Readonly<
  Record<BeatAccent, { freqHz: number; gain: number; decaySec: number }>
> = {
  downbeat: { freqHz: 1480, gain: 0.9, decaySec: 0.036 },
  secondary: { freqHz: 1100, gain: 0.72, decaySec: 0.032 },
  beat: { freqHz: 880, gain: 0.62, decaySec: 0.03 },
  subdivision: { freqHz: 660, gain: 0.3, decaySec: 0.022 },
};

export class WebAudioClock implements ClockSource {
  readonly mode: ClockMode = 'web-audio';

  private ctx: AudioContextWithExtensions | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly visualTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly timeline = new BeatTimeline();

  private isRunning = false;
  private bpm: number;
  private timeSignature: TimeSignature;
  private subdivision: ClickSubdivision;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private autoLatencyMs = 0;
  private sinkId: string;
  private readonly supportsSetSinkId = detectSupportsSetSinkId();

  private currentBar = 1;
  private currentBeatInBar = 1;
  private nextBeatIndex = 0;
  private nextSubdivisionIndex = 0;
  private nextNoteAudioTimeSec = 0;

  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();

  constructor(options?: WebAudioClockOptions) {
    this.bpm = clampBpm(options?.bpm ?? DEFAULT_BPM);
    this.timeSignature = options?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this.subdivision = options?.subdivision ?? 1;
    this.volume = Math.max(0, Math.min(1, options?.volume ?? 0.8));
    this.muted = options?.muted ?? false;
    this.manualOffsetMs = options?.manualOffsetMs ?? 0;
    this.sinkId = options?.sinkId ?? '';
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      return;
    }

    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    this.refreshAutoLatency(ctx);

    const startAudioTimeSec = ctx.currentTime + START_LEAD_SEC;
    const startAudiblePerfMs = this.audioTimeToAudiblePerfMs(ctx, startAudioTimeSec);

    this.timeline.start(startAudiblePerfMs, this.bpm, this.timeSignature);
    this.isRunning = true;
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.nextBeatIndex = 0;
    this.nextSubdivisionIndex = 0;
    this.nextNoteAudioTimeSec = startAudioTimeSec;

    this.scheduleAhead(ctx);
    this.schedulerTimer = setInterval(() => {
      if (this.ctx && this.isRunning) {
        this.scheduleAhead(this.ctx);
      }
    }, LOOKAHEAD_INTERVAL_MS);

    this.notifyState();
  }

  stop(): void {
    if (!this.isRunning && this.schedulerTimer === null) {
      return;
    }
    this.isRunning = false;
    this.timeline.stop();
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    for (const timer of this.visualTimers) {
      clearTimeout(timer);
    }
    this.visualTimers.clear();
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.notifyState();
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }

  setBpm(bpm: number): void {
    const clamped = clampBpm(bpm);
    if (clamped === this.bpm) {
      return;
    }
    this.bpm = clamped;
    if (this.isRunning && this.ctx) {
      const changePerfMs = this.audioTimeToAudiblePerfMs(this.ctx, this.nextNoteAudioTimeSec);
      this.timeline.setBpm(changePerfMs, clamped);
    }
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
    if (this.nextSubdivisionIndex >= subdivision) {
      this.nextSubdivisionIndex = 0;
    }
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

  async setSinkId(sinkId: string): Promise<void> {
    this.sinkId = sinkId;
    if (!this.supportsSetSinkId) {
      this.notifyState();
      throw new Error('AudioContext.setSinkId() is not supported in this browser.');
    }
    const ctx = this.ensureContext();
    if (typeof ctx.setSinkId !== 'function') {
      this.notifyState();
      throw new Error('AudioContext.setSinkId() is not available.');
    }
    await ctx.setSinkId(sinkId);
    this.refreshAutoLatency(ctx);
    this.notifyState();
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
      volume: this.volume,
      muted: this.muted,
      manualOffsetMs: this.manualOffsetMs,
      autoLatencyMs: this.autoLatencyMs,
      sinkId: this.sinkId,
      supportsSetSinkId: this.supportsSetSinkId,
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

  private ensureContext(): AudioContextWithExtensions {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' }) as AudioContextWithExtensions;
      if (this.sinkId && typeof this.ctx.setSinkId === 'function') {
        void this.ctx.setSinkId(this.sinkId).catch(() => {
          // Ignore invalid persisted device IDs; UI can select a valid sink.
        });
      }
      this.refreshAutoLatency(this.ctx);
    }
    return this.ctx;
  }

  private refreshAutoLatency(ctx: AudioContextWithExtensions): void {
    this.autoLatencyMs = computeAutoLatencyMs(ctx.baseLatency, ctx.outputLatency);
  }

  private audioTimeToAudiblePerfMs(ctx: AudioContextWithExtensions, audioTimeSec: number): number {
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (
        typeof ts.contextTime === 'number' &&
        typeof ts.performanceTime === 'number' &&
        ts.contextTime > 0 &&
        ts.performanceTime > 0
      ) {
        return ts.performanceTime + (audioTimeSec - ts.contextTime) * 1000;
      }
    }
    const baseMs = computeAutoLatencyMs(ctx.baseLatency, ctx.outputLatency);
    return performance.now() + (audioTimeSec - ctx.currentTime) * 1000 + baseMs;
  }

  private scheduleAhead(ctx: AudioContextWithExtensions): void {
    this.refreshAutoLatency(ctx);
    while (this.nextNoteAudioTimeSec < ctx.currentTime + SCHEDULE_AHEAD_SEC) {
      const beatIndex = this.nextBeatIndex;
      const subIndex = this.nextSubdivisionIndex;
      const numerator = this.timeSignature.numerator;
      const barIndex = Math.floor(beatIndex / numerator);
      const beatInBar = (beatIndex % numerator) + 1;
      const accent = classifyBeatAccent(beatInBar, subIndex, this.timeSignature);
      const audioTimeSec = this.nextNoteAudioTimeSec;
      const audiblePerfTimeMs =
        this.audioTimeToAudiblePerfMs(ctx, audioTimeSec) + this.manualOffsetMs;

      if (!this.muted && this.volume > 0) {
        this.scheduleClickSound(ctx, audioTimeSec, accent);
      }

      const event: BeatEvent = {
        beatIndex,
        barIndex,
        beatInBar,
        subdivisionIndex: subIndex,
        subdivision: this.subdivision,
        accent,
        bpm: this.bpm,
        audiblePerfTimeMs,
      };
      this.scheduleVisualBeat(event);

      // Advance cursor by one subdivision step.
      const subDurationSec = 60 / this.bpm / this.subdivision;
      this.nextNoteAudioTimeSec += subDurationSec;
      this.nextSubdivisionIndex += 1;
      if (this.nextSubdivisionIndex >= this.subdivision) {
        this.nextSubdivisionIndex = 0;
        this.nextBeatIndex += 1;
      }
    }
  }

  private scheduleClickSound(
    ctx: AudioContextWithExtensions,
    audioTimeSec: number,
    accent: BeatAccent,
  ): void {
    const voice = CLICK_VOICES[accent];
    const peakGain = Math.max(0.0001, voice.gain * this.volume);

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = accent === 'downbeat' ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(voice.freqHz, audioTimeSec);
    // Subtle pitch drop gives a crisp woodblock-like transient that cuts through e-kit drums.
    osc.frequency.exponentialRampToValueAtTime(voice.freqHz * 0.65, audioTimeSec + voice.decaySec);

    env.gain.setValueAtTime(0.0001, audioTimeSec);
    env.gain.linearRampToValueAtTime(peakGain, audioTimeSec + 0.0015);
    env.gain.exponentialRampToValueAtTime(0.0001, audioTimeSec + voice.decaySec);

    osc.connect(env);
    env.connect(ctx.destination);
    osc.start(audioTimeSec);
    osc.stop(audioTimeSec + voice.decaySec + 0.01);
  }

  private scheduleVisualBeat(event: BeatEvent): void {
    const waitMs = Math.max(0, event.audiblePerfTimeMs - performance.now());
    const timer = setTimeout(() => {
      this.visualTimers.delete(timer);
      if (!this.isRunning) {
        return;
      }
      if (event.subdivisionIndex === 0) {
        this.currentBar = event.barIndex + 1;
        this.currentBeatInBar = event.beatInBar;
      }
      for (const listener of this.beatListeners) {
        listener(event);
      }
      if (event.subdivisionIndex === 0) {
        this.notifyState();
      }
    }, waitMs);
    this.visualTimers.add(timer);
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

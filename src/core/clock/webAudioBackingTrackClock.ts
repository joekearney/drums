import { BeatMapTimeline, clampPlaybackRate, computeCountInStartSec } from './beatMapTimeline';
import type { BeatMapV1 } from './beatMapTypes';
import { DEFAULT_TIME_SIGNATURE, computeAutoLatencyMs } from './beatTimeline';
import type {
  AudioClockOptions,
  BackingTrackClock,
  BackingTrackLoopRange,
  BackingTrackStemMix,
  BeatAccent,
  BeatEvent,
  BeatListener,
  BeatSnapshot,
  BpmChangeListener,
  ClickSubdivision,
  ClockDiagnostics,
  ClockMode,
  ClockState,
  ClockStateListener,
} from './types';

const LOOKAHEAD_INTERVAL_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.12;
const START_LEAD_SEC = 0.05;

interface ClickVoice {
  readonly freqHz: number;
  readonly gain: number;
  readonly decaySec: number;
}

const CLICK_VOICES: Record<BeatAccent, ClickVoice> = {
  downbeat: { freqHz: 1480, gain: 0.9, decaySec: 0.036 },
  secondary: { freqHz: 1100, gain: 0.72, decaySec: 0.032 },
  beat: { freqHz: 880, gain: 0.62, decaySec: 0.03 },
  subdivision: { freqHz: 660, gain: 0.3, decaySec: 0.022 },
};

interface AudioContextWithExtensions extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

export interface WebAudioBackingTrackBuffers {
  readonly original?: AudioBuffer | null;
  readonly noDrums?: AudioBuffer | null;
  readonly drums?: AudioBuffer | null;
}

export interface WebAudioBackingTrackMediaUrls {
  readonly original?: string | null;
  readonly noDrums?: string | null;
  readonly drums?: string | null;
}

export interface WebAudioBackingTrackClockOptions extends AudioClockOptions {
  readonly playbackRate?: number;
  readonly muteInFlaggedSilence?: boolean;
  readonly stemMix?: Partial<BackingTrackStemMix>;
}

interface ActiveStemNodes {
  original?: { source: AudioBufferSourceNode; gain: GainNode };
  noDrums?: { source: AudioBufferSourceNode; gain: GainNode };
  drums?: { source: AudioBufferSourceNode; gain: GainNode };
}

interface PitchPreservingAudioElement extends HTMLAudioElement {
  preservesPitch: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
}

interface ActiveMediaStem {
  readonly el: PitchPreservingAudioElement;
  readonly source: MediaElementAudioSourceNode;
  readonly gain: GainNode;
}

interface ActiveMediaStems {
  original?: ActiveMediaStem;
  noDrums?: ActiveMediaStem;
  drums?: ActiveMediaStem;
}

/**
 * Single-AudioContext variable-tempo backing track + click fallback clock for
 * browser dev and offline `.drumsbundle` playback.
 */
export class WebAudioBackingTrackClock implements BackingTrackClock {
  readonly mode: ClockMode = 'backing-track';

  private ctx: AudioContextWithExtensions | null = null;
  private sinkReadyPromise: Promise<void> | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly visualTimers = new Set<ReturnType<typeof setTimeout>>();

  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();

  private timeline: BeatMapTimeline | null = null;
  private buffers: WebAudioBackingTrackBuffers = {};
  private mediaUrls: WebAudioBackingTrackMediaUrls = {};
  private activeNodes: ActiveStemNodes = {};
  private activeMedia: ActiveMediaStems = {};

  private isRunning = false;
  private playbackRate: number;
  private loopRange: BackingTrackLoopRange | null = null;
  private stemMix: BackingTrackStemMix;
  private subdivision: ClickSubdivision;
  private accentDownbeat: boolean;
  private muteInFlaggedSilence: boolean;
  private countInBars: 0 | 1 | 2 = 0;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private autoLatencyMs = 0;
  private sinkId: string;

  private anchorTrackSec = 0;
  private anchorAudioTimeSec = 0;
  private anchorPerfMs = 0;
  private nextBeatIndex = 0;
  private currentBar = 1;
  private currentBeatInBar = 1;
  private lastBpm = 120;

  constructor(options?: WebAudioBackingTrackClockOptions) {
    this.playbackRate = clampPlaybackRate(options?.playbackRate ?? 1);
    this.subdivision = options?.subdivision ?? 1;
    this.accentDownbeat = options?.accentDownbeat ?? false;
    this.muteInFlaggedSilence = options?.muteInFlaggedSilence ?? true;
    this.volume = Math.max(0, Math.min(1, options?.volume ?? 0.8));
    this.muted = options?.muted ?? false;
    this.manualOffsetMs = options?.manualOffsetMs ?? 0;
    this.sinkId = options?.sinkId ?? '';
    this.stemMix = {
      original: options?.stemMix?.original ?? 0,
      noDrums: options?.stemMix?.noDrums ?? 1,
      drums: options?.stemMix?.drums ?? 0,
      click: options?.stemMix?.click ?? 0.8,
    };
  }

  loadBeatMap(
    beatMap: BeatMapV1,
    buffers?: WebAudioBackingTrackBuffers,
    mediaUrls?: WebAudioBackingTrackMediaUrls,
  ): void {
    const wasRunning = this.isRunning;
    if (wasRunning) {
      this.stop();
    }
    this.timeline = new BeatMapTimeline(beatMap, this.playbackRate);
    this.buffers = buffers ?? {};
    this.mediaUrls = mediaUrls ?? {};
    this.anchorTrackSec = 0;
    this.countInBars = beatMap.solverKnobs.defaultClickStyle.countInBars;
    this.lastBpm = beatMap.gridInfo.medianBpm || 120;
    this.notifyState();
  }

  updateBeatMap(beatMap: BeatMapV1): void {
    this.timeline = new BeatMapTimeline(beatMap, this.playbackRate);
    this.lastBpm = beatMap.gridInfo.medianBpm || this.lastBpm;
    const t = this.getTrackTimeSec();
    this.nextBeatIndex = Math.ceil(this.timeline.getBeatAtTimeSec(t));
    this.notifyState();
  }

  setBuffers(buffers: WebAudioBackingTrackBuffers): void {
    this.buffers = buffers;
    if (this.isRunning) {
      const t = this.getTrackTimeSec();
      this.stopStemNodes();
      this.anchorTrackSec = t;
      const ctx = this.ctx;
      if (ctx) {
        this.anchorAudioTimeSec = ctx.currentTime + 0.02;
        this.anchorPerfMs = this.audioTimeToAudiblePerfMs(ctx, this.anchorAudioTimeSec);
        this.startStemNodes(ctx, this.anchorAudioTimeSec, this.anchorTrackSec);
      }
    }
  }

  getTimeline(): BeatMapTimeline | null {
    return this.timeline;
  }

  async start(): Promise<void> {
    if (this.isRunning || !this.timeline) {
      return;
    }
    const ctx = this.ensureContext();
    if (this.sinkReadyPromise) {
      await this.sinkReadyPromise;
    }
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    this.refreshAutoLatency(ctx);

    const startSec = computeCountInStartSec(this.timeline, this.anchorTrackSec, this.countInBars);
    const startAudioTimeSec = ctx.currentTime + START_LEAD_SEC;
    this.anchorTrackSec = startSec;
    this.anchorAudioTimeSec = startAudioTimeSec;
    this.anchorPerfMs = this.audioTimeToAudiblePerfMs(ctx, startAudioTimeSec);
    this.nextBeatIndex = Math.ceil(this.timeline.getBeatAtTimeSec(startSec) - 1e-6);
    this.isRunning = true;

    this.startStemNodes(ctx, startAudioTimeSec, startSec);
    this.scheduleAhead(ctx);
    this.schedulerTimer = setInterval(() => {
      if (!this.isRunning || !this.ctx) return;
      this.scheduleAhead(this.ctx);
    }, LOOKAHEAD_INTERVAL_MS);

    this.notifyState();
  }

  stop(): void {
    if (!this.isRunning) {
      return;
    }
    this.anchorTrackSec = Math.max(0, this.getTrackTimeSec());
    this.isRunning = false;
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.stopStemNodes();
    this.clearVisualTimers();
    this.notifyState();
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  seek(trackTimeSec: number): void {
    const clamped = Number.isFinite(trackTimeSec) ? trackTimeSec : 0;
    this.anchorTrackSec = clamped;
    if (this.timeline) {
      this.nextBeatIndex = Math.ceil(this.timeline.getBeatAtTimeSec(clamped));
    }
    if (this.isRunning && this.ctx) {
      this.stopStemNodes();
      this.clearVisualTimers();
      this.anchorAudioTimeSec = this.ctx.currentTime + 0.02;
      this.anchorPerfMs = this.audioTimeToAudiblePerfMs(this.ctx, this.anchorAudioTimeSec);
      this.startStemNodes(this.ctx, this.anchorAudioTimeSec, clamped);
    }
    this.notifyState();
  }

  setPlaybackRate(rate: number): void {
    const next = clampPlaybackRate(rate);
    if (next === this.playbackRate) return;
    if (this.isRunning && this.ctx) {
      this.anchorTrackSec = this.getTrackTimeSec();
      this.anchorAudioTimeSec = this.ctx.currentTime;
      this.anchorPerfMs = this.audioTimeToAudiblePerfMs(this.ctx, this.anchorAudioTimeSec);
    }
    this.playbackRate = next;
    this.timeline?.setPlaybackRate(next);
    for (const node of [this.activeNodes.original, this.activeNodes.noDrums, this.activeNodes.drums]) {
      if (node) {
        node.source.playbackRate.setValueAtTime(next, this.ctx?.currentTime ?? 0);
      }
    }
    for (const media of [this.activeMedia.original, this.activeMedia.noDrums, this.activeMedia.drums]) {
      if (media) {
        media.el.preservesPitch = true;
        media.el.webkitPreservesPitch = true;
        media.el.mozPreservesPitch = true;
        media.el.playbackRate = next;
      }
    }
    this.notifyState();
  }

  setLoop(loop: BackingTrackLoopRange | null): void {
    this.loopRange = loop;
    this.notifyState();
  }

  setStemMix(mix: Partial<BackingTrackStemMix>): void {
    this.stemMix = {
      original: mix.original ?? this.stemMix.original,
      noDrums: mix.noDrums ?? this.stemMix.noDrums,
      drums: mix.drums ?? this.stemMix.drums,
      click: mix.click ?? this.stemMix.click,
    };
    const now = this.ctx?.currentTime ?? 0;
    if (this.activeNodes.original) {
      this.activeNodes.original.gain.gain.setValueAtTime(this.stemMix.original, now);
    }
    if (this.activeNodes.noDrums) {
      this.activeNodes.noDrums.gain.gain.setValueAtTime(this.stemMix.noDrums, now);
    }
    if (this.activeNodes.drums) {
      this.activeNodes.drums.gain.gain.setValueAtTime(this.stemMix.drums, now);
    }
    if (this.activeMedia.original) {
      this.activeMedia.original.gain.gain.setValueAtTime(this.stemMix.original, now);
    }
    if (this.activeMedia.noDrums) {
      this.activeMedia.noDrums.gain.gain.setValueAtTime(this.stemMix.noDrums, now);
    }
    if (this.activeMedia.drums) {
      this.activeMedia.drums.gain.gain.setValueAtTime(this.stemMix.drums, now);
    }
    this.notifyState();
  }

  setMuteInFlaggedSilence(enabled: boolean): void {
    this.muteInFlaggedSilence = enabled;
    this.notifyState();
  }

  setCountInBars(bars: 0 | 1 | 2): void {
    this.countInBars = bars;
    this.notifyState();
  }

  getTrackTimeSec(): number {
    if (!this.isRunning || !this.ctx) {
      return this.anchorTrackSec;
    }
    const elapsedSec = Math.max(0, this.ctx.currentTime - this.anchorAudioTimeSec);
    return this.wrapLoopTime(this.anchorTrackSec + elapsedSec * this.playbackRate);
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  getStemMix(): BackingTrackStemMix {
    return this.stemMix;
  }

  getLoop(): BackingTrackLoopRange | null {
    return this.loopRange;
  }

  setBpm(): void {
    // Variable-tempo backing track tempo is controlled via setPlaybackRate().
  }

  setTimeSignature(): void {
    // Meter is driven by BeatMapV1.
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
    this.manualOffsetMs = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    this.notifyState();
  }

  async setSinkId(sinkId: string): Promise<void> {
    this.sinkId = sinkId;
    if (this.ctx && typeof this.ctx.setSinkId === 'function') {
      await this.ctx.setSinkId(sinkId).catch(() => {});
    }
    this.notifyState();
  }

  getBeatAtTimestamp(tsMs: number): BeatSnapshot {
    if (!this.timeline) {
      return {
        isRunning: this.isRunning,
        beatPosition: 0,
        barIndex: 0,
        beatInBar: 1,
        bpm: this.lastBpm,
        beatDurationMs: 60000 / this.lastBpm,
        timeSignature: DEFAULT_TIME_SIGNATURE,
      };
    }
    const effectivePerfMs = tsMs - this.manualOffsetMs;
    const trackTimeSec = this.isRunning
      ? this.wrapLoopTime(
          this.anchorTrackSec + ((effectivePerfMs - this.anchorPerfMs) / 1000) * this.playbackRate,
        )
      : this.anchorTrackSec;
    return this.timeline.getSnapshotAtTrackTimeSec(trackTimeSec, this.isRunning);
  }

  getState(): ClockState {
    const snap = this.getBeatAtTimestamp(this.anchorPerfMs);
    return {
      mode: this.mode,
      isRunning: this.isRunning,
      bpm: snap.bpm,
      timeSignature: snap.timeSignature,
      subdivision: this.subdivision,
      accentDownbeat: this.accentDownbeat,
      volume: this.volume,
      muted: this.muted,
      manualOffsetMs: this.manualOffsetMs,
      autoLatencyMs: this.autoLatencyMs,
      sinkId: this.sinkId,
      supportsSetSinkId: typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype,
      midiOutputId: '',
      resolvedMidiOutputName: null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      currentBar: this.currentBar,
      currentBeatInBar: this.currentBeatInBar,
    };
  }

  getDiagnostics(): ClockDiagnostics {
    const ctx = this.ctx;
    return {
      mode: this.mode,
      contextState: ctx?.state ?? 'uninitialized',
      sampleRate: ctx?.sampleRate ?? null,
      currentTimeSec: ctx ? Math.round(ctx.currentTime * 1000) / 1000 : null,
      baseLatencyMs: ctx && typeof ctx.baseLatency === 'number' ? Math.round(ctx.baseLatency * 10000) / 10 : null,
      outputLatencyMs:
        ctx && typeof ctx.outputLatency === 'number' ? Math.round(ctx.outputLatency * 10000) / 10 : null,
      autoLatencyMs: this.autoLatencyMs,
      manualOffsetMs: this.manualOffsetMs,
      sinkId: this.sinkId,
      perfNowMs: Math.round(performance.now() * 100) / 100,
      outputTimestampContextTimeSec: null,
      outputTimestampPerfTimeMs: null,
      timelineStartPerfMs: this.anchorPerfMs,
      startAudioTimeSec: this.anchorAudioTimeSec,
      startAnchorDriftMs: 0,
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
        const pending = this.ctx
          .setSinkId(this.sinkId)
          .catch(() => {})
          .finally(() => {
            if (this.sinkReadyPromise === pending) this.sinkReadyPromise = null;
          });
        this.sinkReadyPromise = pending;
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

  private startStemNodes(
    ctx: AudioContextWithExtensions,
    startAudioTimeSec: number,
    startTrackSec: number,
  ): void {
    const startOne = (
      buf: AudioBuffer | null | undefined,
      gainVal: number,
    ): { source: AudioBufferSourceNode; gain: GainNode } | undefined => {
      if (!buf) return undefined;
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.playbackRate.setValueAtTime(this.playbackRate, startAudioTimeSec);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(gainVal, startAudioTimeSec);
      source.connect(gain);
      gain.connect(ctx.destination);
      if (startTrackSec < 0) {
        source.start(startAudioTimeSec + Math.abs(startTrackSec) / this.playbackRate, 0);
      } else if (startTrackSec < buf.duration) {
        source.start(startAudioTimeSec, startTrackSec);
      }
      return { source, gain };
    };

    const startMedia = (
      url: string | null | undefined,
      gainVal: number,
    ): ActiveMediaStem | undefined => {
      if (!url || typeof Audio === 'undefined' || typeof ctx.createMediaElementSource !== 'function') {
        return undefined;
      }
      const el = new Audio(url) as PitchPreservingAudioElement;
      el.crossOrigin = 'anonymous';
      el.preload = 'auto';
      el.preservesPitch = true;
      el.webkitPreservesPitch = true;
      el.mozPreservesPitch = true;
      el.playbackRate = this.playbackRate;
      el.currentTime = Math.max(0, startTrackSec);
      const source = ctx.createMediaElementSource(el);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(gainVal, startAudioTimeSec);
      source.connect(gain);
      gain.connect(ctx.destination);
      const preRollMs =
        startTrackSec < 0 ? (Math.abs(startTrackSec) / this.playbackRate) * 1000 : 0;
      const delayMs = Math.max(0, (startAudioTimeSec - ctx.currentTime) * 1000) + preRollMs;
      if (delayMs <= 2) {
        void el.play().catch(() => {});
      } else {
        const timer = setTimeout(() => {
          this.visualTimers.delete(timer);
          if (this.isRunning) {
            void el.play().catch(() => {});
          }
        }, delayMs);
        this.visualTimers.add(timer);
      }
      return { el, source, gain };
    };

    const hasMediaUrls = Boolean(this.mediaUrls.original || this.mediaUrls.noDrums || this.mediaUrls.drums);
    if (hasMediaUrls && typeof Audio !== 'undefined') {
      this.activeMedia = {
        original: startMedia(this.mediaUrls.original, this.stemMix.original),
        noDrums: startMedia(this.mediaUrls.noDrums, this.stemMix.noDrums),
        drums: startMedia(this.mediaUrls.drums, this.stemMix.drums),
      };
      this.activeNodes = {};
      return;
    }

    this.activeNodes = {
      original: startOne(this.buffers.original, this.stemMix.original),
      noDrums: startOne(this.buffers.noDrums, this.stemMix.noDrums),
      drums: startOne(this.buffers.drums, this.stemMix.drums),
    };
  }

  private stopStemNodes(): void {
    for (const node of [this.activeNodes.original, this.activeNodes.noDrums, this.activeNodes.drums]) {
      if (!node) continue;
      try {
        node.source.stop();
        node.source.disconnect();
        node.gain.disconnect();
      } catch {
        // Ignore already-stopped nodes.
      }
    }
    this.activeNodes = {};
    for (const media of [this.activeMedia.original, this.activeMedia.noDrums, this.activeMedia.drums]) {
      if (!media) continue;
      try {
        media.el.pause();
        media.source.disconnect();
        media.gain.disconnect();
        media.el.src = '';
      } catch {
        // Ignore teardown errors.
      }
    }
    this.activeMedia = {};
  }

  private wrapLoopTime(trackTimeSec: number): number {
    if (!this.loopRange || !this.timeline) return trackTimeSec;
    const startSec = this.timeline.getTimeSecForBeat(this.loopRange.startBeat);
    const endSec = this.timeline.getTimeSecForBeat(this.loopRange.endBeat);
    if (endSec <= startSec + 0.05 || trackTimeSec < endSec) {
      return trackTimeSec;
    }
    const span = endSec - startSec;
    return startSec + ((trackTimeSec - startSec) % span);
  }

  private isInFlaggedSilence(trackTimeSec: number): boolean {
    if (!this.timeline) return false;
    for (const flag of this.timeline.getBeatMap().flaggedRegions) {
      if (
        (flag.kind === 'intro_silence' || flag.kind === 'trailing_silence') &&
        trackTimeSec >= flag.startSec &&
        trackTimeSec <= flag.endSec
      ) {
        return true;
      }
    }
    return false;
  }

  private scheduleAhead(ctx: AudioContextWithExtensions): void {
    const tl = this.timeline;
    if (!tl) return;
    this.refreshAutoLatency(ctx);

    const horizonTrackSec =
      this.anchorTrackSec +
      (ctx.currentTime + SCHEDULE_AHEAD_SEC - this.anchorAudioTimeSec) * this.playbackRate;

    let guard = 0;
    while (guard < 24) {
      const bIdx = this.nextBeatIndex;
      const bTrackSec = tl.getTimeSecForBeat(bIdx);
      if (bTrackSec > horizonTrackSec) {
        break;
      }
      guard += 1;
      const audioTimeSec =
        this.anchorAudioTimeSec + (bTrackSec - this.anchorTrackSec) / this.playbackRate;

      if (audioTimeSec >= ctx.currentTime - 0.01) {
        const accent = tl.getAccentForBeatIndex(bIdx, 0);
        const effVol = Math.max(0, Math.min(1, this.volume * this.stemMix.click));
        const inSilence =
          bTrackSec >= 0 && this.muteInFlaggedSilence && this.isInFlaggedSilence(bTrackSec);
        if (!this.muted && effVol > 0 && !inSilence) {
          this.scheduleClickSound(ctx, Math.max(ctx.currentTime, audioTimeSec), accent, effVol);
        }

        const bpm = tl.getBpmAtBeat(bIdx);
        const barIndex = tl.getBarIndexForBeat(bIdx);
        const beatInBar = Math.floor(tl.getBeatInBar(bIdx));
        const audiblePerfTimeMs =
          this.audioTimeToAudiblePerfMs(ctx, audioTimeSec) + this.manualOffsetMs;
        const ev: BeatEvent = {
          beatIndex: bIdx,
          barIndex,
          beatInBar,
          subdivisionIndex: 0,
          subdivision: 1,
          accent,
          bpm,
          audiblePerfTimeMs,
        };
        this.scheduleVisualBeat(ev);
      }

      this.nextBeatIndex += 1;
    }
  }

  private scheduleClickSound(
    ctx: AudioContextWithExtensions,
    audioTimeSec: number,
    accent: BeatAccent,
    volume: number,
  ): void {
    const soundAccent: BeatAccent =
      !this.accentDownbeat && (accent === 'downbeat' || accent === 'secondary') ? 'beat' : accent;
    const voice = CLICK_VOICES[soundAccent];
    const peakGain = Math.max(0.0001, voice.gain * volume);

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = soundAccent === 'downbeat' ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(voice.freqHz, audioTimeSec);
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
      if (!this.isRunning) return;
      this.currentBar = event.barIndex + 1;
      this.currentBeatInBar = event.beatInBar;
      if (Math.abs(event.bpm - this.lastBpm) >= 0.1) {
        this.lastBpm = event.bpm;
        for (const listener of this.bpmListeners) {
          listener(event.bpm);
        }
      }
      for (const listener of this.beatListeners) {
        listener(event);
      }
      this.notifyState();
    }, waitMs);
    this.visualTimers.add(timer);
  }

  private clearVisualTimers(): void {
    for (const timer of this.visualTimers) {
      clearTimeout(timer);
    }
    this.visualTimers.clear();
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

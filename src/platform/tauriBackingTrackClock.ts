import {
  BeatMapTimeline,
  DEFAULT_TIME_SIGNATURE,
  clampPlaybackRate,
  computeCountInStartSec,
  type AudioClockOptions,
  type AudioTestToneBus,
  type BackingTrackClock,
  type BackingTrackLoopRange,
  type BackingTrackStemMix,
  type BeatEvent,
  type BeatListener,
  type BeatMapV1,
  type BeatSnapshot,
  type BpmChangeListener,
  type ClickChannelAssignment,
  type ClickSubdivision,
  type ClockDiagnostics,
  type ClockMode,
  type ClockState,
  type ClockStateListener,
} from '../core/clock';
import type { TauriIpcClient } from './tauriIpc';
import type {
  ClockBridge,
  NativeBusRouteResolutionDto,
  NativeChannelAssignmentDto,
  NativeClockIpcEvent,
} from './tauriPlatform';

function toAssignment(dto: NativeChannelAssignmentDto): ClickChannelAssignment {
  if (dto.mode === 'mono') {
    return { mode: 'mono', channel: Math.max(0, Math.round(dto.channel ?? 0)) };
  }
  return {
    mode: 'stereo',
    left: Math.max(0, Math.round(dto.left ?? 0)),
    right: Math.max(0, Math.round(dto.right ?? 1)),
  };
}

function normalizeDeviceKey(deviceId: string): string {
  return deviceId === '' ? 'default' : deviceId;
}

export interface TauriBackingLoadRequest {
  readonly beatMap: BeatMapV1;
  readonly originalPath?: string | null;
  readonly noDrumsPath?: string | null;
  readonly drumsPath?: string | null;
  readonly playbackRate?: number;
  readonly stemMix?: Partial<BackingTrackStemMix>;
  readonly startTrackSec?: number;
}

interface NativeBackingStartResultDto {
  readonly startEngineMs: number;
  readonly startTrackSec: number;
  readonly playbackRate: number;
  readonly sampleRate: number;
  readonly hardwareLatencyMs: number;
}

export interface NativeBackingLoadProgressDto {
  readonly phase: string;
  readonly progress01: number;
  readonly etaSec: number | null;
  readonly readyToPlay: boolean;
  readonly secondaryLoading: boolean;
}

export type BackingLoadProgressListener = (progress: NativeBackingLoadProgressDto) => void;

/**
 * Thin desktop IPC adapter driving `crates/drums-engine/` multi-bus backing playback
 * (`Playback 1–2` backing track + `Playback 3–4` / mono click) on shared `mach_absolute_time`.
 */
export class TauriBackingTrackClock implements BackingTrackClock {
  readonly mode: ClockMode = 'backing-track';

  private readonly ipc: TauriIpcClient;
  private readonly clockBridge: ClockBridge;
  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();
  private readonly loadProgressListeners = new Set<BackingLoadProgressListener>();
  private unlistenLoadProgress: (() => void) | null = null;

  private timeline: BeatMapTimeline | null = null;
  private isRunning = false;
  private disposed = false;
  private playbackRate = 1;
  private loopRange: BackingTrackLoopRange | null = null;
  private stemMix: BackingTrackStemMix = {
    original: 0,
    noDrums: 1,
    drums: 0,
    click: 0.8,
  };
  private subdivision: ClickSubdivision = 1;
  private accentDownbeat = false;
  private muteInFlaggedSilence = true;
  private countInBars: 0 | 1 | 2 = 0;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private autoLatencyMs = 0;
  private sinkId: string;
  private sampleRate: number | null = null;

  private anchorStartPerfMs = 0;
  private anchorTrackSec = 0;
  private currentBar = 1;
  private currentBeatInBar = 1;
  private lastBpm = 120;
  private clickChannelMappings: Record<string, ClickChannelAssignment>;
  private backingChannelMappings: Record<string, ClickChannelAssignment>;
  private clickChannelAssignment: ClickChannelAssignment = { mode: 'stereo', left: 0, right: 1 };
  private resolvedClickChannelAssignment: ClickChannelAssignment = {
    mode: 'stereo',
    left: 0,
    right: 1,
  };
  private backingChannelAssignment: ClickChannelAssignment = { mode: 'stereo', left: 0, right: 1 };
  private resolvedBackingChannelAssignment: ClickChannelAssignment = {
    mode: 'stereo',
    left: 0,
    right: 1,
  };
  private resolvedAudioDeviceName: string | null = null;
  private resolvedAudioDeviceChannelCount: number | null = null;
  private audioRoutingFallbackReason: string | null = null;
  private backingRoutingFallbackReason: string | null = null;
  private testTonePlaying = false;
  private subscribedPromise: Promise<void> | null = null;

  constructor(ipc: TauriIpcClient, clockBridge: ClockBridge, options?: AudioClockOptions) {
    this.ipc = ipc;
    this.clockBridge = clockBridge;
    this.accentDownbeat = options?.accentDownbeat ?? false;
    this.volume = Math.max(0, Math.min(1, options?.volume ?? 0.8));
    this.muted = options?.muted ?? false;
    this.manualOffsetMs = options?.manualOffsetMs ?? 0;
    this.sinkId = options?.sinkId ?? '';
    this.clickChannelMappings = { ...(options?.clickChannelMappings ?? {}) };
    this.backingChannelMappings = { ...(options?.backingChannelMappings ?? {}) };
    const savedClick = this.clickChannelMappings[normalizeDeviceKey(this.sinkId)];
    if (savedClick) {
      this.clickChannelAssignment = savedClick;
      this.resolvedClickChannelAssignment = savedClick;
    }
    const savedBacking = this.backingChannelMappings[normalizeDeviceKey(this.sinkId)];
    if (savedBacking) {
      this.backingChannelAssignment = savedBacking;
      this.resolvedBackingChannelAssignment = savedBacking;
    }
    this.ensureSubscribed();
    this.pushInitialRouting();
  }

  async loadTrack(req: TauriBackingLoadRequest): Promise<void> {
    this.playbackRate = clampPlaybackRate(req.playbackRate ?? this.playbackRate);
    this.stemMix = {
      original: req.stemMix?.original ?? this.stemMix.original,
      noDrums: req.stemMix?.noDrums ?? this.stemMix.noDrums,
      drums: req.stemMix?.drums ?? this.stemMix.drums,
      click: req.stemMix?.click ?? this.stemMix.click,
    };
    this.anchorTrackSec = req.startTrackSec ?? 0;
    this.countInBars = req.beatMap.solverKnobs.defaultClickStyle.countInBars;
    this.timeline = new BeatMapTimeline(req.beatMap, this.playbackRate);
    this.lastBpm = req.beatMap.gridInfo.medianBpm || 120;

    await this.ipc.invoke('backing_load', {
      request: {
        beatMapJson: JSON.stringify(req.beatMap),
        originalPath: req.originalPath ?? null,
        noDrumsPath: req.noDrumsPath ?? null,
        drumsPath: req.drumsPath ?? null,
        playbackRate: this.playbackRate,
        stemMix: this.stemMix,
        clickStyle: {
          accentDownbeat: this.accentDownbeat,
          muteInFlaggedSilence: this.muteInFlaggedSilence,
          volume: this.volume,
          muted: this.muted,
        },
        startTrackSec: this.anchorTrackSec,
      },
    });
    this.notifyState();
  }

  async updateBeatMap(beatMap: BeatMapV1): Promise<void> {
    this.timeline = new BeatMapTimeline(beatMap, this.playbackRate);
    this.lastBpm = beatMap.gridInfo.medianBpm || this.lastBpm;
    await this.ipc
      .invoke('backing_update_beatmap', { beatMapJson: JSON.stringify(beatMap) })
      .catch(() => {});
    this.notifyState();
  }

  unload(): void {
    this.stop();
    this.timeline = null;
    this.anchorTrackSec = 0;
    void this.ipc.invoke('backing_unload').catch(() => {});
    this.notifyState();
  }

  async start(): Promise<void> {
    if (this.isRunning || this.disposed || !this.timeline) {
      return;
    }
    this.ensureSubscribed();
    if (this.subscribedPromise) {
      await this.subscribedPromise;
    }
    const startSec = computeCountInStartSec(this.timeline, this.anchorTrackSec, this.countInBars);
    if (Math.abs(startSec - this.anchorTrackSec) > 1e-6) {
      this.anchorTrackSec = startSec;
      await this.ipc.invoke('backing_seek', { trackTimeSec: startSec }).catch(() => {});
    }
    const res = await this.ipc.invoke<NativeBackingStartResultDto>('backing_start');
    if (this.disposed) return;
    if (res && typeof res.startEngineMs === 'number') {
      this.anchorStartPerfMs = this.clockBridge.engineMsToPerfMs(res.startEngineMs);
      this.anchorTrackSec = res.startTrackSec;
      this.playbackRate = res.playbackRate;
      this.timeline.setPlaybackRate(res.playbackRate);
      this.sampleRate = res.sampleRate;
      this.autoLatencyMs = Math.round(res.hardwareLatencyMs * 10) / 10;
      this.isRunning = true;
      this.notifyState();
    }
  }

  stop(): void {
    if (!this.isRunning) {
      return;
    }
    this.anchorTrackSec = Math.max(0, this.getTrackTimeSec());
    this.isRunning = false;
    void this.ipc.invoke('backing_stop').catch(() => {});
    void this.ipc.invoke('backing_seek', { trackTimeSec: this.anchorTrackSec }).catch(() => {});
    this.notifyState();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.unlistenLoadProgress?.();
    this.unlistenLoadProgress = null;
  }

  onLoadProgress(listener: BackingLoadProgressListener): () => void {
    this.loadProgressListeners.add(listener);
    return () => {
      this.loadProgressListeners.delete(listener);
    };
  }

  seek(trackTimeSec: number): void {
    this.anchorTrackSec = Number.isFinite(trackTimeSec) ? trackTimeSec : 0;
    if (this.isRunning) {
      this.anchorStartPerfMs = performance.now();
    }
    void this.ipc.invoke('backing_seek', { trackTimeSec: this.anchorTrackSec }).catch(() => {});
    this.notifyState();
  }

  setPlaybackRate(rate: number): void {
    const clamped = clampPlaybackRate(rate);
    if (this.isRunning) {
      this.anchorTrackSec = this.getTrackTimeSec();
      this.anchorStartPerfMs = performance.now();
    }
    this.playbackRate = clamped;
    this.timeline?.setPlaybackRate(clamped);
    void this.ipc.invoke('backing_set_rate', { rate: clamped }).catch(() => {});
    this.notifyState();
  }

  setLoop(loop: BackingTrackLoopRange | null): void {
    this.loopRange = loop;
    const nativeLoop =
      loop && this.timeline
        ? {
            startSec: this.timeline.getTimeSecForBeat(loop.startBeat),
            endSec: this.timeline.getTimeSecForBeat(loop.endBeat),
          }
        : null;
    void this.ipc.invoke('backing_set_loop', { loopRange: nativeLoop }).catch(() => {});
    this.notifyState();
  }

  setStemMix(mix: Partial<BackingTrackStemMix>): void {
    this.stemMix = {
      original: mix.original ?? this.stemMix.original,
      noDrums: mix.noDrums ?? this.stemMix.noDrums,
      drums: mix.drums ?? this.stemMix.drums,
      click: mix.click ?? this.stemMix.click,
    };
    void this.ipc.invoke('backing_set_stem_mix', { mix: this.stemMix }).catch(() => {});
    this.notifyState();
  }

  setMuteInFlaggedSilence(enabled: boolean): void {
    this.muteInFlaggedSilence = enabled;
    this.pushClickStyle();
    this.notifyState();
  }

  setCountInBars(bars: 0 | 1 | 2): void {
    this.countInBars = bars;
    this.notifyState();
  }

  getTrackTimeSec(): number {
    if (!this.isRunning) {
      return this.anchorTrackSec;
    }
    const elapsedSec = Math.max(0, (performance.now() - this.anchorStartPerfMs) / 1000);
    return this.anchorTrackSec + elapsedSec * this.playbackRate;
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

  setBpm(): void {}
  setTimeSignature(): void {}
  setSubdivision(subdivision: ClickSubdivision): void {
    this.subdivision = subdivision;
    this.notifyState();
  }

  setAccentDownbeat(enabled: boolean): void {
    this.accentDownbeat = enabled;
    this.pushClickStyle();
    this.notifyState();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.pushClickStyle();
    this.notifyState();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.pushClickStyle();
    this.notifyState();
  }

  setManualOffsetMs(offsetMs: number): void {
    this.manualOffsetMs = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    void this.ipc.invoke('clock_set_manual_offset_ms', { offsetMs: this.manualOffsetMs }).catch(() => {});
    this.notifyState();
  }

  async setSinkId(sinkId: string): Promise<void> {
    this.sinkId = sinkId;
    const savedClick = this.clickChannelMappings[normalizeDeviceKey(sinkId)];
    if (savedClick) this.clickChannelAssignment = savedClick;
    const savedBacking = this.backingChannelMappings[normalizeDeviceKey(sinkId)];
    if (savedBacking) this.backingChannelAssignment = savedBacking;
    const routing = await this.ipc
      .invoke<NativeBusRouteResolutionDto>('audio_set_output_device', { deviceId: sinkId })
      .catch(() => null);
    if (routing && !this.disposed) this.applyClickRouting(routing);
    const backingRouting = await this.ipc
      .invoke<NativeBusRouteResolutionDto>('audio_get_backing_routing')
      .catch(() => null);
    if (backingRouting && !this.disposed) this.applyBackingRouting(backingRouting);
    this.notifyState();
  }

  async setClickChannelAssignment(
    deviceId: string,
    assignment: ClickChannelAssignment,
  ): Promise<void> {
    this.clickChannelMappings[normalizeDeviceKey(deviceId)] = assignment;
    this.clickChannelAssignment = assignment;
    const routing = await this.ipc.invoke<NativeBusRouteResolutionDto>(
      'audio_set_click_assignment',
      { deviceId, assignment },
    );
    if (routing && !this.disposed) {
      this.applyClickRouting(routing);
    } else {
      this.notifyState();
    }
  }

  async setBackingChannelAssignment(
    deviceId: string,
    assignment: ClickChannelAssignment,
  ): Promise<void> {
    this.backingChannelMappings[normalizeDeviceKey(deviceId)] = assignment;
    this.backingChannelAssignment = assignment;
    const routing = await this.ipc.invoke<NativeBusRouteResolutionDto>(
      'audio_set_backing_assignment',
      { deviceId, assignment },
    );
    if (routing && !this.disposed) {
      this.applyBackingRouting(routing);
    } else {
      this.notifyState();
    }
  }

  async playTestTone(bus: AudioTestToneBus = 'click'): Promise<void> {
    this.testTonePlaying = true;
    this.notifyState();
    try {
      await this.ipc.invoke<void>('audio_play_test_tone', { bus });
    } catch (err) {
      this.testTonePlaying = false;
      this.notifyState();
      throw err;
    }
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
      ? this.anchorTrackSec + ((effectivePerfMs - this.anchorStartPerfMs) / 1000) * this.playbackRate
      : this.anchorTrackSec;
    return this.timeline.getSnapshotAtTrackTimeSec(trackTimeSec, this.isRunning);
  }

  getState(): ClockState {
    const snap = this.getBeatAtTimestamp(this.anchorStartPerfMs);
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
      supportsSetSinkId: true,
      midiOutputId: '',
      resolvedMidiOutputName: null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      currentBar: this.currentBar,
      currentBeatInBar: this.currentBeatInBar,
      clickChannelAssignment: this.clickChannelAssignment,
      resolvedClickChannelAssignment: this.resolvedClickChannelAssignment,
      backingChannelAssignment: this.backingChannelAssignment,
      resolvedBackingChannelAssignment: this.resolvedBackingChannelAssignment,
      resolvedAudioDeviceName: this.resolvedAudioDeviceName,
      resolvedAudioDeviceChannelCount: this.resolvedAudioDeviceChannelCount,
      audioRoutingFallbackReason: this.audioRoutingFallbackReason,
      backingRoutingFallbackReason: this.backingRoutingFallbackReason,
      testTonePlaying: this.testTonePlaying,
    };
  }

  getDiagnostics(): ClockDiagnostics {
    return {
      mode: this.mode,
      contextState: this.isRunning ? 'running (CoreAudio)' : 'stopped (CoreAudio)',
      sampleRate: this.sampleRate,
      currentTimeSec: null,
      baseLatencyMs: null,
      outputLatencyMs: this.autoLatencyMs,
      autoLatencyMs: this.autoLatencyMs,
      manualOffsetMs: this.manualOffsetMs,
      sinkId: this.sinkId,
      perfNowMs: Math.round(performance.now() * 100) / 100,
      outputTimestampContextTimeSec: null,
      outputTimestampPerfTimeMs: null,
      timelineStartPerfMs: this.anchorStartPerfMs,
      startAudioTimeSec: null,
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

  private pushInitialRouting(): void {
    for (const [deviceKey, assignment] of Object.entries(this.clickChannelMappings)) {
      const deviceId = deviceKey === 'default' ? '' : deviceKey;
      void this.ipc.invoke('audio_set_click_assignment', { deviceId, assignment }).catch(() => {});
    }
    for (const [deviceKey, assignment] of Object.entries(this.backingChannelMappings)) {
      const deviceId = deviceKey === 'default' ? '' : deviceKey;
      void this.ipc
        .invoke('audio_set_backing_assignment', { deviceId, assignment })
        .catch(() => {});
    }
    if (this.sinkId) {
      void this.ipc
        .invoke<NativeBusRouteResolutionDto>('audio_set_output_device', { deviceId: this.sinkId })
        .then((routing) => {
          if (routing && !this.disposed) this.applyClickRouting(routing);
        })
        .catch(() => {});
    } else {
      void this.ipc
        .invoke<NativeBusRouteResolutionDto>('audio_get_routing')
        .then((routing) => {
          if (routing && !this.disposed) this.applyClickRouting(routing);
        })
        .catch(() => {});
    }
    void this.ipc
      .invoke<NativeBusRouteResolutionDto>('audio_get_backing_routing')
      .then((routing) => {
        if (routing && !this.disposed) this.applyBackingRouting(routing);
      })
      .catch(() => {});
  }

  private applyClickRouting(routing: NativeBusRouteResolutionDto): void {
    this.clickChannelAssignment = toAssignment(routing.requestedAssignment);
    this.resolvedClickChannelAssignment = toAssignment(routing.resolvedAssignment);
    this.resolvedAudioDeviceName = routing.resolvedDeviceName;
    this.resolvedAudioDeviceChannelCount = routing.resolvedChannelCount;
    this.audioRoutingFallbackReason = routing.fallbackReason;
    this.notifyState();
  }

  private applyBackingRouting(routing: NativeBusRouteResolutionDto): void {
    this.backingChannelAssignment = toAssignment(routing.requestedAssignment);
    this.resolvedBackingChannelAssignment = toAssignment(routing.resolvedAssignment);
    this.resolvedAudioDeviceName = routing.resolvedDeviceName;
    this.resolvedAudioDeviceChannelCount = routing.resolvedChannelCount;
    this.backingRoutingFallbackReason = routing.fallbackReason;
    this.notifyState();
  }

  private pushClickStyle(): void {
    void this.ipc
      .invoke('backing_set_click_style', {
        style: {
          accentDownbeat: this.accentDownbeat,
          muteInFlaggedSilence: this.muteInFlaggedSilence,
          volume: this.volume,
          muted: this.muted,
        },
      })
      .catch(() => {});
  }

  private ensureSubscribed(): void {
    if (this.subscribedPromise) {
      return;
    }
    const onEvent = this.ipc.createChannel<NativeClockIpcEvent>((ev) => {
      if (this.disposed) return;
      if (ev.kind === 'backingStarted') {
        this.anchorStartPerfMs = this.clockBridge.engineMsToPerfMs(ev.startEngineMs);
        this.anchorTrackSec = ev.startTrackSec;
        this.playbackRate = ev.playbackRate;
        this.sampleRate = ev.sampleRate;
        this.autoLatencyMs = Math.round(ev.hardwareLatencyMs * 10) / 10;
        this.isRunning = true;
        this.notifyState();
      } else if (ev.kind === 'backingPosition') {
        this.anchorTrackSec = ev.trackTimeSec;
        this.anchorStartPerfMs = this.clockBridge.engineMsToPerfMs(ev.engineMs);
        if (Math.abs(ev.bpm - this.lastBpm) >= 0.1) {
          this.lastBpm = ev.bpm;
          for (const l of this.bpmListeners) l(ev.bpm);
        }
      } else if (ev.kind === 'stopped') {
        this.isRunning = false;
        this.notifyState();
      } else if (ev.kind === 'routingChanged') {
        this.applyClickRouting(ev.routing);
        void this.ipc
          .invoke<NativeBusRouteResolutionDto>('audio_get_backing_routing')
          .then((routing) => {
            if (routing && !this.disposed) this.applyBackingRouting(routing);
          })
          .catch(() => {});
      } else if (ev.kind === 'testToneState') {
        this.testTonePlaying = ev.playing;
        this.notifyState();
      } else if (ev.kind === 'beat') {
        const beatEvent: BeatEvent = {
          beatIndex: ev.beatIndex,
          barIndex: ev.barIndex,
          beatInBar: ev.beatInBar,
          subdivisionIndex: ev.subdivisionIndex,
          subdivision: Math.max(1, Math.min(4, ev.subdivision)) as ClickSubdivision,
          accent: ev.accent,
          bpm: ev.bpm,
          audiblePerfTimeMs: this.clockBridge.engineMsToPerfMs(ev.audibleEngineMs),
        };
        this.currentBar = ev.barIndex + 1;
        this.currentBeatInBar = ev.beatInBar;
        for (const l of this.beatListeners) l(beatEvent);
        this.notifyState();
      }
    });
    this.subscribedPromise = this.ipc.invoke<void>('clock_subscribe', { onEvent }).catch(() => {
      this.subscribedPromise = null;
    });

    if (!this.unlistenLoadProgress) {
      void this.ipc
        .listen<NativeBackingLoadProgressDto>('backing-load-progress', (payload) => {
          if (this.disposed) return;
          for (const listener of this.loadProgressListeners) {
            listener(payload);
          }
        })
        .then((fn) => {
          if (this.disposed) {
            fn();
          } else {
            this.unlistenLoadProgress = fn;
          }
        })
        .catch(() => {});
    }
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

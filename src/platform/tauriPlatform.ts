import { WebAudioDrumSynth } from '../core/audio';
import {
  BeatTimeline,
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  type AudioClockOptions,
  type AudioOutputDeviceInfo,
  type AudioOutputProvider,
  type AudioTestToneBus,
  type BeatAccent,
  type BeatEvent,
  type BeatListener,
  type BeatSnapshot,
  type BpmChangeListener,
  type ClickChannelAssignment,
  type ClickSubdivision,
  type ClockDiagnostics,
  type ClockMode,
  type ClockSource,
  type ClockState,
  type ClockStateListener,
  type TimeSignature,
} from '../core/clock';
import {
  MidiMessageParser,
  type MidiConnectOptions,
  type MidiConnectionState,
  type MidiEventListener,
  type MidiPortInfo,
  type MidiStateListener,
  type MidiTransport,
} from '../core/midi';
import {
  InMemorySessionStore,
  IndexedDbSessionStore,
  LocalStorageSettingsStore,
} from '../core/storage';
import { TauriBackingTrackClock } from './tauriBackingTrackClock';
import { createRealTauriIpc, type TauriIpcClient } from './tauriIpc';
import { TauriPlexCatalog } from './tauriPlexCatalog';
import { TauriLocalTrackLibrary } from './tauriTrackLibrary';
import type { PlatformServices, TakeStorageHandle, WakeLockAdapter } from './types';

export interface NativeAudioOutputDeviceDto {
  readonly deviceId: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly channelCount: number;
  readonly channelNames: readonly string[];
  readonly sampleRate: number;
}

export interface NativeChannelAssignmentDto {
  readonly mode: 'stereo' | 'mono';
  readonly left?: number;
  readonly right?: number;
  readonly channel?: number;
}

export interface NativeBusRouteResolutionDto {
  readonly requestedDeviceId: string;
  readonly resolvedDeviceId: string;
  readonly resolvedDeviceName: string;
  readonly resolvedChannelCount: number;
  readonly requestedAssignment: NativeChannelAssignmentDto;
  readonly resolvedAssignment: NativeChannelAssignmentDto;
  readonly fallbackReason: string | null;
}

export interface NativeClockStartResultDto {
  readonly startEngineMs: number;
  readonly sampleRate: number;
  readonly hardwareLatencyMs: number;
  readonly routing: NativeBusRouteResolutionDto;
}

export type NativeMidiIpcEvent =
  | {
      readonly kind: 'frame';
      readonly portId: string;
      readonly portName: string;
      readonly timestampMs: number;
      readonly data: readonly number[];
    }
  | {
      readonly kind: 'ports';
      readonly inputs: readonly MidiPortInfo[];
      readonly outputs: readonly MidiPortInfo[];
    };

export type NativeClockIpcEvent =
  | {
      readonly kind: 'started';
      readonly startEngineMs: number;
      readonly bpm: number;
      readonly timeSignature: TimeSignature;
      readonly sampleRate: number;
      readonly hardwareLatencyMs: number;
    }
  | { readonly kind: 'stopped' }
  | {
      readonly kind: 'segmentAdded';
      readonly segment: {
        readonly startEngineMs: number;
        readonly startBeat: number;
        readonly bpm: number;
      };
      readonly bpm: number;
    }
  | {
      readonly kind: 'beat';
      readonly beatIndex: number;
      readonly barIndex: number;
      readonly beatInBar: number;
      readonly subdivisionIndex: number;
      readonly subdivision: number;
      readonly accent: BeatAccent;
      readonly bpm: number;
      readonly audibleEngineMs: number;
    }
  | {
      readonly kind: 'backingStarted';
      readonly startEngineMs: number;
      readonly startTrackSec: number;
      readonly playbackRate: number;
      readonly sampleRate: number;
      readonly hardwareLatencyMs: number;
    }
  | {
      readonly kind: 'backingPosition';
      readonly trackTimeSec: number;
      readonly beatPosition: number;
      readonly bpm: number;
      readonly engineMs: number;
    }
  | { readonly kind: 'routingChanged'; readonly routing: NativeBusRouteResolutionDto }
  | { readonly kind: 'testToneState'; readonly playing: boolean };

interface NativeClockDiagnosticsDto {
  readonly contextState: string;
  readonly sampleRate: number | null;
  readonly hardwareLatencyMs: number;
  readonly manualOffsetMs: number;
  readonly sinkId: string;
  readonly engineNowMs: number;
  readonly timelineStartEngineMs: number | null;
}

/**
 * Aligns Rust's `mach_absolute_time` engine epoch to browser `performance.now()`.
 * Both CoreMIDI packet timestamps and CoreAudio BeatTimeline timestamps shift by the
 * same constant offset, so IPC latency cancels out identically in `errorMs`.
 */
export class ClockBridge {
  private offsetMs = 0;

  constructor(initialOffsetMs = 0) {
    this.offsetMs = initialOffsetMs;
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  async calibrate(ipc: TauriIpcClient, samples = 3): Promise<number> {
    let bestRtt = Infinity;
    let bestOffset = this.offsetMs;
    const count = Math.max(1, samples);

    for (let i = 0; i < count; i += 1) {
      const t0 = performance.now();
      const engineMs = await ipc.invoke<number>('engine_ping');
      const t1 = performance.now();
      const rtt = Math.max(0, t1 - t0);
      if (rtt < bestRtt) {
        bestRtt = rtt;
        const perfMid = t0 + rtt / 2;
        bestOffset = perfMid - engineMs;
      }
    }

    this.offsetMs = bestOffset;
    return bestOffset;
  }

  engineMsToPerfMs(engineMs: number): number {
    return engineMs + this.offsetMs;
  }

  perfMsToEngineMs(perfMs: number): number {
    return perfMs - this.offsetMs;
  }
}

export class TauriCoreMidiTransport implements MidiTransport {
  private readonly ipc: TauriIpcClient;
  private readonly clockBridge: ClockBridge;
  private readonly parser = new MidiMessageParser();
  private state: MidiConnectionState = 'idle';
  private error: string | null = null;
  private sysexEnabled = true;
  private inputs: readonly MidiPortInfo[] = [];
  private outputs: readonly MidiPortInfo[] = [];
  private enabledInputIds: ReadonlySet<string> | null = null;
  private connectGeneration = 0;
  private readonly eventListeners = new Set<MidiEventListener>();
  private readonly stateListeners = new Set<MidiStateListener>();

  constructor(ipc: TauriIpcClient, clockBridge: ClockBridge) {
    this.ipc = ipc;
    this.clockBridge = clockBridge;
  }

  async connect(options?: MidiConnectOptions): Promise<void> {
    void options;
    const generation = ++this.connectGeneration;
    this.state = 'connecting';
    this.error = null;
    this.notifyState();

    const onEvent = this.ipc.createChannel<NativeMidiIpcEvent>((msg) => {
      if (generation !== this.connectGeneration) {
        return;
      }
      if (msg.kind === 'ports') {
        this.inputs = msg.inputs;
        this.outputs = msg.outputs;
        this.notifyState();
        return;
      }
      if (this.enabledInputIds !== null && !this.enabledInputIds.has(msg.portId)) {
        return;
      }
      const parsed = this.parser.parse({
        portId: msg.portId,
        portName: msg.portName,
        timestampMs: this.clockBridge.engineMsToPerfMs(msg.timestampMs),
        data: Uint8Array.from(msg.data),
      });
      if (parsed !== null) {
        for (const listener of this.eventListeners) {
          listener(parsed);
        }
      }
    });

    try {
      const response = await this.ipc.invoke<{
        inputs: readonly MidiPortInfo[];
        outputs: readonly MidiPortInfo[];
      }>('midi_connect', { onEvent });

      if (generation !== this.connectGeneration) {
        return;
      }
      this.parser.reset();
      this.inputs = response.inputs;
      this.outputs = response.outputs;
      this.sysexEnabled = true;
      this.state = 'connected';
      this.error = null;
      this.syncEnabledInputsToNative();
      this.notifyState();
    } catch (err) {
      if (generation !== this.connectGeneration) {
        return;
      }
      this.state = 'error';
      this.error = err instanceof Error ? err.message : String(err);
      this.inputs = [];
      this.outputs = [];
      this.notifyState();
    }
  }

  disconnect(): void {
    this.connectGeneration += 1;
    this.parser.reset();
    this.inputs = [];
    this.outputs = [];
    this.state = 'idle';
    this.error = null;
    void this.ipc.invoke('midi_disconnect').catch(() => {});
    this.notifyState();
  }

  isSysexEnabled(): boolean {
    return this.sysexEnabled;
  }

  getState(): MidiConnectionState {
    return this.state;
  }

  getError(): string | null {
    return this.error;
  }

  getInputs(): readonly MidiPortInfo[] {
    return this.inputs;
  }

  getOutputs(): readonly MidiPortInfo[] {
    return this.outputs;
  }

  setEnabledInputIds(ids: ReadonlySet<string> | null): void {
    this.enabledInputIds = ids === null ? null : new Set(ids);
    this.syncEnabledInputsToNative();
  }

  send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number): void {
    if (!outputId) {
      return;
    }
    const payload = bytes instanceof Uint8Array ? Array.from(bytes) : [...bytes];
    const timestampEngineMs =
      typeof timestampMs === 'number' && Number.isFinite(timestampMs)
        ? this.clockBridge.perfMsToEngineMs(timestampMs)
        : null;
    void this.ipc
      .invoke('midi_send', {
        outputId,
        bytes: payload,
        timestampEngineMs,
      })
      .catch(() => {});
  }

  subscribeEvents(listener: MidiEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  subscribeState(listener: MidiStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private syncEnabledInputsToNative(): void {
    const ids = this.enabledInputIds === null ? null : Array.from(this.enabledInputIds);
    void this.ipc.invoke('midi_set_enabled_inputs', { ids }).catch(() => {});
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

function toClickAssignment(dto: NativeChannelAssignmentDto): ClickChannelAssignment {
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

export class TauriCoreAudioClock implements ClockSource {
  readonly mode: ClockMode = 'web-audio';

  private readonly ipc: TauriIpcClient;
  private readonly clockBridge: ClockBridge;
  private readonly timeline = new BeatTimeline();
  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();
  private readonly visualTimers = new Set<ReturnType<typeof setTimeout>>();

  private isRunning = false;
  private disposed = false;
  private bpm: number;
  private timeSignature: TimeSignature;
  private subdivision: ClickSubdivision;
  private accentDownbeat: boolean;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;
  private autoLatencyMs = 0;
  private sinkId: string;
  private sampleRate: number | null = null;
  private lastStartPerfMs: number | null = null;
  private currentBar = 1;
  private currentBeatInBar = 1;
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
    this.bpm = clampBpm(options?.bpm ?? DEFAULT_BPM);
    this.timeSignature = options?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this.subdivision = options?.subdivision ?? 1;
    this.accentDownbeat = options?.accentDownbeat ?? false;
    this.volume = Math.max(0, Math.min(1, options?.volume ?? 0.8));
    this.muted = options?.muted ?? false;
    this.manualOffsetMs = options?.manualOffsetMs ?? 0;
    this.sinkId = options?.sinkId ?? '';
    this.clickChannelMappings = { ...(options?.clickChannelMappings ?? {}) };
    this.backingChannelMappings = { ...(options?.backingChannelMappings ?? {}) };
    const savedInitial = this.clickChannelMappings[normalizeDeviceKey(this.sinkId)];
    if (savedInitial) {
      this.clickChannelAssignment = savedInitial;
      this.resolvedClickChannelAssignment = savedInitial;
    }
    const savedBacking = this.backingChannelMappings[normalizeDeviceKey(this.sinkId)];
    if (savedBacking) {
      this.backingChannelAssignment = savedBacking;
      this.resolvedBackingChannelAssignment = savedBacking;
    }

    this.ensureSubscribed();
    this.pushInitialSettings();
  }

  async start(): Promise<void> {
    if (this.isRunning || this.disposed) {
      return;
    }
    this.ensureSubscribed();
    if (this.subscribedPromise) {
      await this.subscribedPromise;
    }
    this.pushInitialSettings();
    this.isRunning = true;
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.notifyState();
    try {
      const result = await this.ipc.invoke<NativeClockStartResultDto>('clock_start');
      if (this.disposed || !this.isRunning) {
        return;
      }
      if (result && typeof result.startEngineMs === 'number') {
        const startPerfMs = this.clockBridge.engineMsToPerfMs(result.startEngineMs);
        this.lastStartPerfMs = startPerfMs;
        this.sampleRate = result.sampleRate;
        this.autoLatencyMs = Math.round(result.hardwareLatencyMs * 10) / 10;
        this.timeline.start(startPerfMs, this.bpm, this.timeSignature);
        if (result.routing) {
          this.applyRouting(result.routing);
        } else {
          this.notifyState();
        }
      }
    } catch (err) {
      this.isRunning = false;
      this.timeline.stop();
      this.notifyState();
      throw err;
    }
  }

  stop(): void {
    if (!this.isRunning) {
      return;
    }
    this.isRunning = false;
    this.timeline.stop();
    this.clearVisualTimers();
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    void this.ipc.invoke('clock_stop').catch(() => {});
    this.notifyState();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  setBpm(bpm: number): void {
    const clamped = clampBpm(bpm);
    if (clamped === this.bpm) {
      return;
    }
    this.bpm = clamped;
    void this.ipc.invoke('clock_set_bpm', { bpm: clamped }).catch(() => {});
    for (const listener of this.bpmListeners) {
      listener(clamped);
    }
    this.notifyState();
  }

  setTimeSignature(ts: TimeSignature): void {
    this.timeSignature = ts;
    this.timeline.setTimeSignature(ts);
    void this.ipc.invoke('clock_set_time_signature', { timeSignature: ts }).catch(() => {});
    this.notifyState();
  }

  setSubdivision(subdivision: ClickSubdivision): void {
    if (this.subdivision === subdivision) {
      return;
    }
    this.subdivision = subdivision;
    void this.ipc.invoke('clock_set_subdivision', { subdivision }).catch(() => {});
    this.notifyState();
  }

  setAccentDownbeat(enabled: boolean): void {
    if (this.accentDownbeat === enabled) {
      return;
    }
    this.accentDownbeat = enabled;
    void this.ipc.invoke('clock_set_accent_downbeat', { enabled }).catch(() => {});
    this.notifyState();
  }

  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.volume = clamped;
    void this.ipc.invoke('clock_set_volume', { volume: clamped }).catch(() => {});
    this.notifyState();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    void this.ipc.invoke('clock_set_muted', { muted }).catch(() => {});
    this.notifyState();
  }

  setManualOffsetMs(offsetMs: number): void {
    const clamped = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    this.manualOffsetMs = clamped;
    void this.ipc.invoke('clock_set_manual_offset_ms', { offsetMs: clamped }).catch(() => {});
    this.notifyState();
  }

  async setSinkId(sinkId: string): Promise<void> {
    this.sinkId = sinkId;
    const saved = this.clickChannelMappings[normalizeDeviceKey(sinkId)];
    if (saved) {
      this.clickChannelAssignment = saved;
    }
    const savedBacking = this.backingChannelMappings[normalizeDeviceKey(sinkId)];
    if (savedBacking) {
      this.backingChannelAssignment = savedBacking;
    }
    const routing = await this.ipc.invoke<NativeBusRouteResolutionDto>('audio_set_output_device', {
      deviceId: sinkId,
    });
    if (routing) {
      this.applyRouting(routing);
    }
    const backingRouting = await this.ipc
      .invoke<NativeBusRouteResolutionDto>('audio_get_backing_routing')
      .catch(() => null);
    if (backingRouting && !this.disposed) {
      this.applyBackingRouting(backingRouting);
    } else if (!routing) {
      this.notifyState();
    }
  }

  async setClickChannelAssignment(
    deviceId: string,
    assignment: ClickChannelAssignment,
  ): Promise<void> {
    const key = normalizeDeviceKey(deviceId);
    this.clickChannelMappings[key] = assignment;
    this.clickChannelAssignment = assignment;
    const routing = await this.ipc.invoke<NativeBusRouteResolutionDto>(
      'audio_set_click_assignment',
      {
        deviceId,
        assignment,
      },
    );
    if (routing) {
      this.applyRouting(routing);
    } else {
      this.notifyState();
    }
  }

  async setBackingChannelAssignment(
    deviceId: string,
    assignment: ClickChannelAssignment,
  ): Promise<void> {
    const key = normalizeDeviceKey(deviceId);
    this.backingChannelMappings[key] = assignment;
    this.backingChannelAssignment = assignment;
    const routing = await this.ipc.invoke<NativeBusRouteResolutionDto>(
      'audio_set_backing_assignment',
      {
        deviceId,
        assignment,
      },
    );
    if (routing) {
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
      timelineStartPerfMs:
        this.lastStartPerfMs !== null ? Math.round(this.lastStartPerfMs * 100) / 100 : null,
      startAudioTimeSec: null,
      startAnchorDriftMs: 0,
    };
  }

  async refreshDiagnostics(): Promise<NativeClockDiagnosticsDto> {
    const diag = await this.ipc.invoke<NativeClockDiagnosticsDto>('clock_get_diagnostics');
    this.sampleRate = diag.sampleRate;
    this.autoLatencyMs = Math.round(diag.hardwareLatencyMs * 10) / 10;
    if (diag.timelineStartEngineMs !== null) {
      this.lastStartPerfMs = this.clockBridge.engineMsToPerfMs(diag.timelineStartEngineMs);
    }
    return diag;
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

  private ensureSubscribed(): void {
    if (this.subscribedPromise) {
      return;
    }
    const onEvent = this.ipc.createChannel<NativeClockIpcEvent>((ev) => {
      if (this.disposed) {
        return;
      }
      this.handleNativeEvent(ev);
    });
    this.subscribedPromise = this.ipc.invoke<void>('clock_subscribe', { onEvent }).catch(() => {
      this.subscribedPromise = null;
    });
  }

  private pushInitialSettings(): void {
    void this.ipc.invoke('clock_set_bpm', { bpm: this.bpm }).catch(() => {});
    void this.ipc
      .invoke('clock_set_time_signature', { timeSignature: this.timeSignature })
      .catch(() => {});
    void this.ipc
      .invoke('clock_set_subdivision', { subdivision: this.subdivision })
      .catch(() => {});
    void this.ipc
      .invoke('clock_set_accent_downbeat', { enabled: this.accentDownbeat })
      .catch(() => {});
    void this.ipc.invoke('clock_set_volume', { volume: this.volume }).catch(() => {});
    void this.ipc.invoke('clock_set_muted', { muted: this.muted }).catch(() => {});
    void this.ipc
      .invoke('clock_set_manual_offset_ms', { offsetMs: this.manualOffsetMs })
      .catch(() => {});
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
          if (routing && !this.disposed) this.applyRouting(routing);
        })
        .catch(() => {});
    } else {
      void this.ipc
        .invoke<NativeBusRouteResolutionDto>('audio_get_routing')
        .then((routing) => {
          if (routing && !this.disposed) this.applyRouting(routing);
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

  private applyRouting(routing: NativeBusRouteResolutionDto): void {
    this.clickChannelAssignment = toClickAssignment(routing.requestedAssignment);
    this.resolvedClickChannelAssignment = toClickAssignment(routing.resolvedAssignment);
    this.resolvedAudioDeviceName = routing.resolvedDeviceName;
    this.resolvedAudioDeviceChannelCount = routing.resolvedChannelCount;
    this.audioRoutingFallbackReason = routing.fallbackReason;
    this.notifyState();
  }

  private applyBackingRouting(routing: NativeBusRouteResolutionDto): void {
    this.backingChannelAssignment = toClickAssignment(routing.requestedAssignment);
    this.resolvedBackingChannelAssignment = toClickAssignment(routing.resolvedAssignment);
    this.resolvedAudioDeviceName = routing.resolvedDeviceName;
    this.resolvedAudioDeviceChannelCount = routing.resolvedChannelCount;
    this.backingRoutingFallbackReason = routing.fallbackReason;
    this.notifyState();
  }

  private handleNativeEvent(ev: NativeClockIpcEvent): void {
    switch (ev.kind) {
      case 'started': {
        const startPerfMs = this.clockBridge.engineMsToPerfMs(ev.startEngineMs);
        this.lastStartPerfMs = startPerfMs;
        this.sampleRate = ev.sampleRate;
        this.autoLatencyMs = Math.round(ev.hardwareLatencyMs * 10) / 10;
        this.timeline.start(startPerfMs, ev.bpm, ev.timeSignature);
        this.isRunning = true;
        this.notifyState();
        break;
      }
      case 'stopped':
        this.isRunning = false;
        this.timeline.stop();
        this.clearVisualTimers();
        this.currentBar = 1;
        this.currentBeatInBar = 1;
        this.notifyState();
        break;
      case 'segmentAdded': {
        const changePerfMs = this.clockBridge.engineMsToPerfMs(ev.segment.startEngineMs);
        this.timeline.setBpm(changePerfMs, ev.bpm);
        break;
      }
      case 'beat': {
        const audiblePerfTimeMs = this.clockBridge.engineMsToPerfMs(ev.audibleEngineMs);
        const beatEvent: BeatEvent = {
          beatIndex: ev.beatIndex,
          barIndex: ev.barIndex,
          beatInBar: ev.beatInBar,
          subdivisionIndex: ev.subdivisionIndex,
          subdivision: Math.max(1, Math.min(4, ev.subdivision)) as ClickSubdivision,
          accent: ev.accent,
          bpm: ev.bpm,
          audiblePerfTimeMs,
        };
        const waitMs = Math.max(0, audiblePerfTimeMs - performance.now());
        if (waitMs <= 1) {
          this.dispatchVisualBeat(beatEvent);
        } else {
          const timer = setTimeout(() => {
            this.visualTimers.delete(timer);
            if (!this.isRunning || this.disposed) return;
            this.dispatchVisualBeat(beatEvent);
          }, waitMs);
          this.visualTimers.add(timer);
        }
        break;
      }
      case 'routingChanged':
        this.applyRouting(ev.routing);
        break;
      case 'testToneState':
        this.testTonePlaying = ev.playing;
        this.notifyState();
        break;
    }
  }

  private dispatchVisualBeat(event: BeatEvent): void {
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

function createTauriAudioOutputProvider(ipc: TauriIpcClient): AudioOutputProvider {
  return {
    supportsOutputSelection: () => true,
    async listOutputs(): Promise<readonly AudioOutputDeviceInfo[]> {
      try {
        const devices =
          await ipc.invoke<readonly NativeAudioOutputDeviceDto[]>('audio_list_outputs');
        return devices.map((d) => ({
          deviceId: d.deviceId,
          label: d.label,
          isDefault: d.isDefault,
          channelCount: d.channelCount,
          channelNames: d.channelNames,
          sampleRate: d.sampleRate,
        }));
      } catch {
        return [];
      }
    },
    subscribeDeviceChange(listener: () => void): () => void {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void ipc
        .listen('audio-outputs-changed', () => {
          listener();
        })
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
  };
}

function createTauriWakeLockAdapter(ipc: TauriIpcClient): WakeLockAdapter {
  return {
    supported: true,
    async acquire(): Promise<() => Promise<void>> {
      const token = await ipc.invoke<number>('wake_lock_acquire');
      let released = false;
      return async () => {
        if (released) {
          return;
        }
        released = true;
        await ipc.invoke('wake_lock_release', { token }).catch(() => {});
      };
    },
  };
}

function createDesktopTakeStorage(): TakeStorageHandle {
  if (typeof globalThis.indexedDB !== 'undefined') {
    return {
      repo: new IndexedDbSessionStore(),
      mode: 'indexeddb',
      unavailableReason: null,
    };
  }
  return {
    repo: new InMemorySessionStore(),
    mode: 'memory',
    unavailableReason: 'IndexedDB is unavailable; takes are kept in memory for this session only.',
  };
}

export async function createTauriPlatform(customIpc?: TauriIpcClient): Promise<PlatformServices> {
  const ipc = customIpc ?? (await createRealTauriIpc());
  const clockBridge = new ClockBridge();
  await clockBridge.calibrate(ipc).catch(() => {});

  const audioOutputs = createTauriAudioOutputProvider(ipc);
  const trackLibrary = new TauriLocalTrackLibrary(ipc);
  const plexCatalog = new TauriPlexCatalog(ipc);
  const wakeLock = createTauriWakeLockAdapter(ipc);
  const settings = new LocalStorageSettingsStore();

  return {
    capabilities: {
      kind: 'desktop',
      supportsAudioOutputSelection: true,
      supportsWakeLock: true,
      multiChannelAudio: true,
      supportsBackingTrack: true,
      supportsLocalStemCache: true,
      supportsPlexCatalog: true,
    },
    createMidiTransport: () => new TauriCoreMidiTransport(ipc, clockBridge),
    createAudioClock: (options) => new TauriCoreAudioClock(ipc, clockBridge, options),
    createBackingTrackClock: (options) => new TauriBackingTrackClock(ipc, clockBridge, options),
    createDrumSynth: (options) => new WebAudioDrumSynth(options),
    audioOutputs,
    createTakeStorage: createDesktopTakeStorage,
    trackLibrary,
    plexCatalog,
    settings,
    wakeLock,
  };
}

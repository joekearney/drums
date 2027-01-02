export type ClockMode = 'web-audio' | 'midi-clock-out' | 'midi-clock-in' | 'backing-track';

export type MidiClockInStatus = 'idle' | 'free-running' | 'locked';

export interface TimeSignature {
  readonly numerator: 3 | 4 | 5 | 6;
  readonly denominator: 4 | 8;
}

export type ClickSubdivision = 1 | 2 | 3 | 4;

export type BeatAccent = 'downbeat' | 'secondary' | 'beat' | 'subdivision';

export interface BeatEvent {
  /** Monotonic beat index since clock start (0, 1, 2, ...). */
  readonly beatIndex: number;
  /** 0-indexed bar number. */
  readonly barIndex: number;
  /** 1-indexed beat within the current bar (1..numerator). */
  readonly beatInBar: number;
  /** 0-indexed subdivision within the beat (0 = main beat, 1..subdivision-1 = off-beats). */
  readonly subdivisionIndex: number;
  readonly subdivision: ClickSubdivision;
  readonly accent: BeatAccent;
  readonly bpm: number;
  /** Audible timestamp on the performance.now() timeline (compensated for output latency + manual offset). */
  readonly audiblePerfTimeMs: number;
}

export interface BeatSnapshot {
  readonly isRunning: boolean;
  /** Continuous beat position since start (0.0 = Beat 1 of Bar 1; 1.5 = halfway between Beat 2 and Beat 3). */
  readonly beatPosition: number;
  readonly barIndex: number;
  /** 1-indexed continuous beat within the bar (1.0 .. < numerator + 1). */
  readonly beatInBar: number;
  readonly bpm: number;
  readonly beatDurationMs: number;
  readonly timeSignature: TimeSignature;
  /** Present in backing-track mode: unscaled song playback position in seconds. */
  readonly trackTimeSec?: number;
  /** Present in backing-track mode: true during synthetic count-in prior to beat 0. */
  readonly isCountIn?: boolean;
}

export type ClickChannelAssignment =
  | { readonly mode: 'stereo'; readonly left: number; readonly right: number }
  | { readonly mode: 'mono'; readonly channel: number };

export type AudioTestToneBus = 'click' | 'backingTrack';

export interface AudioOutputDeviceInfo {
  readonly deviceId: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly channelCount?: number;
  readonly channelNames?: readonly string[];
  readonly sampleRate?: number;
}

export interface ClockState {
  readonly mode: ClockMode;
  readonly isRunning: boolean;
  readonly bpm: number;
  readonly timeSignature: TimeSignature;
  readonly subdivision: ClickSubdivision;
  readonly accentDownbeat: boolean;
  readonly volume: number;
  readonly muted: boolean;
  readonly manualOffsetMs: number;
  readonly autoLatencyMs: number;
  readonly sinkId: string;
  readonly supportsSetSinkId: boolean;
  readonly midiOutputId: string;
  readonly resolvedMidiOutputName: string | null;
  readonly externalSyncStatus: MidiClockInStatus;
  readonly detectedBpm: number | null;
  readonly currentBar: number;
  readonly currentBeatInBar: number;
  readonly clickChannelAssignment?: ClickChannelAssignment;
  readonly resolvedClickChannelAssignment?: ClickChannelAssignment;
  readonly backingChannelAssignment?: ClickChannelAssignment;
  readonly resolvedBackingChannelAssignment?: ClickChannelAssignment;
  readonly backingRoutingFallbackReason?: string | null;
  readonly resolvedAudioDeviceName?: string | null;
  readonly resolvedAudioDeviceChannelCount?: number | null;
  readonly audioRoutingFallbackReason?: string | null;
  readonly testTonePlaying?: boolean;
}

export interface ClockDiagnostics {
  readonly mode?: ClockMode;
  readonly contextState: string;
  readonly sampleRate: number | null;
  readonly currentTimeSec: number | null;
  readonly baseLatencyMs: number | null;
  readonly outputLatencyMs: number | null;
  readonly autoLatencyMs: number;
  readonly manualOffsetMs: number;
  readonly sinkId: string;
  readonly midiOutputId?: string | null;
  readonly resolvedMidiOutputName?: string | null;
  readonly externalSyncStatus?: MidiClockInStatus;
  readonly detectedBpm?: number | null;
  readonly perfNowMs: number;
  readonly outputTimestampContextTimeSec: number | null;
  readonly outputTimestampPerfTimeMs: number | null;
  readonly timelineStartPerfMs: number | null;
  readonly startAudioTimeSec: number | null;
  readonly startAnchorDriftMs: number | null;
}

export type BeatListener = (event: BeatEvent) => void;
export type BpmChangeListener = (bpm: number) => void;
export type ClockStateListener = () => void;

export interface AudioClockOptions {
  readonly bpm?: number;
  readonly timeSignature?: TimeSignature;
  readonly subdivision?: ClickSubdivision;
  readonly accentDownbeat?: boolean;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly manualOffsetMs?: number;
  readonly sinkId?: string;
  readonly clickChannelMappings?: Readonly<Record<string, ClickChannelAssignment>>;
  readonly backingChannelMappings?: Readonly<Record<string, ClickChannelAssignment>>;
}

export interface AudioOutputProvider {
  supportsOutputSelection(): boolean;
  listOutputs(): Promise<readonly AudioOutputDeviceInfo[]>;
  subscribeDeviceChange(listener: () => void): () => void;
}

export interface ClockSource {
  start(): Promise<void> | void;
  stop(): void;
  setBpm(bpm: number): void;
  setTimeSignature(ts: TimeSignature): void;
  setSubdivision(subdivision: ClickSubdivision): void;
  setAccentDownbeat(enabled: boolean): void;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  setManualOffsetMs(offsetMs: number): void;
  setSinkId?(sinkId: string): Promise<void>;
  setClickChannelAssignment?(deviceId: string, assignment: ClickChannelAssignment): Promise<void>;
  setBackingChannelAssignment?(deviceId: string, assignment: ClickChannelAssignment): Promise<void>;
  playTestTone?(bus?: AudioTestToneBus): Promise<void>;
  getBeatAtTimestamp(tsMs: number): BeatSnapshot;
  getState(): ClockState;
  getDiagnostics?(): ClockDiagnostics;
  dispose?(): void;
  onBeat(listener: BeatListener): () => void;
  onBpmChange(listener: BpmChangeListener): () => void;
  onStateChange(listener: ClockStateListener): () => void;
}

export interface BackingTrackStemMix {
  readonly original: number;
  readonly noDrums: number;
  readonly drums: number;
  readonly click: number;
}

export interface BackingTrackLoopRange {
  readonly startBeat: number;
  readonly endBeat: number;
}

export interface BackingTrackClock extends ClockSource {
  seek(trackTimeSec: number): void;
  setPlaybackRate(rate: number): void;
  setLoop(loop: BackingTrackLoopRange | null): void;
  setStemMix(mix: Partial<BackingTrackStemMix>): void;
  setMuteInFlaggedSilence?(enabled: boolean): void;
  setCountInBars?(bars: 0 | 1 | 2): void;
  getTrackTimeSec(): number;
  getPlaybackRate(): number;
  getStemMix(): BackingTrackStemMix;
  getLoop(): BackingTrackLoopRange | null;
}

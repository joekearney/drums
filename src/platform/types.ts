import type { DrumSynth, DrumSynthOptions } from '../core/audio';
import type {
  AudioClockOptions,
  AudioOutputProvider,
  BackingTrackClock,
  BeatMapAnchor,
  BeatMapMeterOverride,
  BeatMapMode,
  BeatMapModeOverride,
  BeatMapOctaveMode,
  BeatMapSectionSplit,
  BeatMapStatus,
  BeatMapV1,
  ClockSource,
} from '../core/clock';
import type { MidiTransport } from '../core/midi';
import type { SettingsStore, StorageRepository } from '../core/storage';

export type PlatformKind = 'web' | 'desktop';

export interface PlatformCapabilities {
  readonly kind: PlatformKind;
  readonly supportsAudioOutputSelection: boolean;
  readonly supportsWakeLock: boolean;
  readonly multiChannelAudio: boolean;
  readonly supportsBackingTrack: boolean;
  readonly supportsLocalStemCache: boolean;
}

export interface WakeLockAdapter {
  readonly supported: boolean;
  /** Acquire a screen wake lock. Returns an async release function; invokes onRelease if the OS drops it. */
  acquire(onRelease?: () => void): Promise<() => Promise<void>>;
}

export interface TakeStorageHandle {
  readonly repo: StorageRepository;
  readonly mode: 'indexeddb' | 'memory';
  readonly unavailableReason: string | null;
}

export interface TrackStemFiles {
  readonly noDrums: string;
  readonly drums?: string;
  readonly bass?: string;
  readonly peaks?: string;
}

export interface TrackStemInfo {
  readonly contentHash: string;
  readonly separator: string;
  readonly tier: 'quality' | 'preview';
  readonly method: string;
  readonly resampler: string;
  readonly sampleRate: number;
  readonly format: string;
  readonly uniformGainScale: number;
  readonly inputPeak?: number;
  readonly separationSec?: number;
  readonly totalSec?: number;
  readonly files: TrackStemFiles;
}

export interface TrackManifest {
  readonly schemaVersion: 1;
  readonly trackId: string;
  readonly title: string;
  readonly artist?: string | null;
  readonly album?: string | null;
  readonly durationSec: number;
  readonly origSampleRate?: number;
  readonly channels?: number;
  readonly sourceHash: string;
  readonly logitsRef?: string;
  readonly peaksPath?: string;
  readonly activeBeatMapRevision: number;
  readonly activeBeatMapStatus: BeatMapStatus;
  readonly activeContentHash?: string;
  readonly stems?: TrackStemInfo;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TrackSummary {
  readonly trackId: string;
  readonly title: string;
  readonly artist?: string | null;
  readonly album?: string | null;
  readonly durationSec: number;
  readonly activeBeatMapRevision: number;
  readonly activeBeatMapStatus: BeatMapStatus;
  readonly medianBpm: number | null;
  readonly bpmMin: number | null;
  readonly bpmMax: number | null;
  readonly chosenMode: BeatMapMode | null;
  readonly flagCount: number;
  readonly hasNoDrumsStem: boolean;
  readonly hasDrumsStem: boolean;
  readonly hasSourceAudio: boolean;
  readonly stemTier?: 'preview' | 'quality' | null;
  readonly stemSeparator?: string | null;
  readonly activeContentHash?: string;
  readonly updatedAt?: string;
}

export interface ResolveBeatMapRequest {
  readonly trackId: string;
  readonly anchors?: readonly BeatMapAnchor[];
  readonly sectionSplits?: readonly BeatMapSectionSplit[];
  readonly modeOverride?: BeatMapModeOverride;
  readonly bpmHint?: number | null;
  readonly octaveMode?: BeatMapOctaveMode;
  readonly meterOverride?: BeatMapMeterOverride;
  readonly downbeatPhaseOffset?: number;
  readonly stiffness?: number;
  readonly globalOffsetMs?: number;
  readonly logitsRef?: string;
}

export type ExtractionJobStage = 'extract-beatmap' | 'separate-stems' | 'export-v51-wav';
export type ExtractionJobStatus = 'running' | 'complete' | 'error';

export interface ExtractionJobEvent {
  readonly jobId: string;
  readonly trackId: string;
  readonly stage: ExtractionJobStage;
  readonly status: ExtractionJobStatus;
  readonly progress01: number;
  readonly message: string;
  readonly error?: string | null;
}

export interface LocalStemPaths {
  readonly sourcePath: string | null;
  readonly noDrumsPath: string | null;
  readonly drumsPath: string | null;
}

export interface TrackLibraryService {
  readonly supportsLocalExtraction: boolean;
  listTracks(): Promise<readonly TrackSummary[]>;
  getTrack(trackId: string): Promise<TrackManifest | null>;
  pickAndImportLocalFile(): Promise<TrackManifest | null>;
  importLocalFilePath?(sourcePath: string): Promise<TrackManifest>;
  getBeatMap(trackId: string, rev?: number | 'latest'): Promise<BeatMapV1 | null>;
  saveBeatMap(beatMap: BeatMapV1): Promise<BeatMapV1>;
  resolveBeatMap(req: ResolveBeatMapRequest): Promise<BeatMapV1>;
  startStemSeparation(trackId: string, tier: 'quality' | 'preview'): Promise<string>;
  subscribeJobs(listener: (job: ExtractionJobEvent) => void): () => void;
  exportV51Wav(
    trackId: string,
    opts: { readonly accentDownbeat: boolean; readonly outDir?: string },
  ): Promise<string[]>;
  getLocalStemPaths(trackId: string): Promise<LocalStemPaths>;
  readPeaks(trackId: string): Promise<Int8Array | null>;
}

export interface PlatformServices {
  readonly capabilities: PlatformCapabilities;
  createMidiTransport(): MidiTransport;
  createAudioClock(options?: AudioClockOptions): ClockSource;
  createBackingTrackClock?(options?: AudioClockOptions): BackingTrackClock;
  createDrumSynth(options?: DrumSynthOptions): DrumSynth;
  readonly audioOutputs: AudioOutputProvider;
  createTakeStorage(): TakeStorageHandle;
  readonly trackLibrary: TrackLibraryService;
  readonly settings: SettingsStore;
  readonly wakeLock: WakeLockAdapter;
}

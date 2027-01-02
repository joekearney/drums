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
  readonly supportsPlexCatalog: boolean;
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

export interface PlexSourceProvenance {
  readonly serverMachineId: string;
  readonly ratingKey: string;
  readonly parentRatingKey?: string;
  readonly guid?: string;
  readonly partId: string;
  readonly partSizeBytes?: number;
  readonly audioCodec: string;
  readonly container: string;
  readonly importedAt: string;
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
  readonly plexSource?: PlexSourceProvenance;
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
  readonly localSourcePath?: string | null;
  readonly sourceManagedByApp?: boolean;
  readonly plexSource?: PlexSourceProvenance | null;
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

export type ExtractionJobStage =
  'download-source' | 'extract-beatmap' | 'separate-stems' | 'export-v51-wav';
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
  clearCachedSource?(trackId: string): Promise<void>;
  revealSourceInFinder?(trackId: string): Promise<void>;
}

export type PlexConnectionKind = 'custom' | 'local' | 'remote' | 'relay';
export type PlexAuthStatus = 'signed-out' | 'pending-pin' | 'signed-in';

export interface PlexConnectionState {
  readonly authStatus: PlexAuthStatus;
  readonly accountName: string | null;
  readonly selectedServerId: string | null;
  readonly selectedServerName: string | null;
  readonly selectedLibraryId: string | null;
  readonly customServerUrl: string | null;
  readonly activeBaseUrl: string | null;
  readonly connectionKind: PlexConnectionKind | null;
  readonly allowRelay: boolean;
  readonly relayApprovalRequired: boolean;
  readonly lastError: string | null;
}

export interface PlexPinAuthChallenge {
  readonly pinId: number;
  readonly code: string;
  readonly authUrl: string;
  readonly expiresAt?: string | null;
}

export interface PlexServerSummary {
  readonly clientIdentifier: string;
  readonly name: string;
  readonly owned: boolean;
  readonly hasDirectConnection: boolean;
  readonly hasRelayConnection: boolean;
}

export interface PlexLibrarySection {
  readonly sectionId: string;
  readonly title: string;
}

export interface PlexArtistItem {
  readonly ratingKey: string;
  readonly title: string;
  readonly thumbPath?: string | null;
}

export interface PlexAlbumItem {
  readonly ratingKey: string;
  readonly title: string;
  readonly artistTitle: string;
  readonly year?: number | null;
  readonly thumbPath?: string | null;
}

export interface PlexTrackItem {
  readonly ratingKey: string;
  readonly guid?: string | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly trackNumber?: number | null;
  readonly durationSec: number;
  readonly audioCodec: string | null;
  readonly container: string | null;
  readonly samplingRate: number | null;
  readonly bitrate: number | null;
  readonly audioChannels: number | null;
  readonly fileSizeBytes: number | null;
  readonly thumbPath?: string | null;
  readonly eligible: boolean;
  readonly ineligibleReason: string | null;
}

export interface PlexSearchResults {
  readonly artists: readonly PlexArtistItem[];
  readonly albums: readonly PlexAlbumItem[];
  readonly tracks: readonly PlexTrackItem[];
}

export interface PlexPagedArtists {
  readonly items: readonly PlexArtistItem[];
  readonly totalSize: number;
  readonly offset: number;
}

export interface PlexCatalogService {
  readonly supported: boolean;
  getConnectionState(): Promise<PlexConnectionState>;
  startPinAuth(): Promise<PlexPinAuthChallenge>;
  pollPinAuth(pinId: number): Promise<PlexConnectionState>;
  connectManual(serverUrl: string, token: string): Promise<PlexConnectionState>;
  disconnect(): Promise<void>;
  listServers(): Promise<readonly PlexServerSummary[]>;
  selectServer(serverId: string): Promise<PlexConnectionState>;
  setCustomServerUrl(url: string | null): Promise<PlexConnectionState>;
  setAllowRelay(allow: boolean): Promise<PlexConnectionState>;
  listMusicLibraries(): Promise<readonly PlexLibrarySection[]>;
  selectLibrary(sectionId: string): Promise<PlexConnectionState>;
  search(query: string): Promise<PlexSearchResults>;
  listArtists(opts?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly filter?: string;
  }): Promise<PlexPagedArtists>;
  listArtistAlbums(artistRatingKey: string): Promise<readonly PlexAlbumItem[]>;
  listAlbumTracks(albumRatingKey: string): Promise<readonly PlexTrackItem[]>;
  importTrack(ratingKey: string): Promise<TrackManifest>;
  getThumbDataUrl?(thumbPath: string): Promise<string | null>;
  openAlbumInWeb?(opts: {
    readonly trackId?: string;
    readonly serverMachineId: string;
    readonly ratingKey: string;
    readonly parentRatingKey?: string | null;
  }): Promise<string>;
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
  readonly plexCatalog: PlexCatalogService;
  readonly settings: SettingsStore;
  readonly wakeLock: WakeLockAdapter;
}

import type { ClickChannelAssignment, ClickSubdivision, ClockMode, TimeSignature } from '../clock';
import type { GroupInclusionOverrides, KitOverrideMap, KitProfile } from '../kit';
import type {
  NoteTerminology,
  SubdivisionGrid,
  SubdivisionMode,
  TimingReferenceMode,
  TimingTargetPresetId,
} from '../timing';

export const SESSION_SCHEMA_VERSION = 1 as const;

export type TimeSignatureTuple = readonly [3 | 4 | 5 | 6, 4 | 8];

export interface StoredTrackRef {
  readonly trackId: string;
  readonly trackTitle: string;
  readonly trackArtist?: string;
  readonly beatMapId: string;
  readonly beatMapRevision: number;
  readonly beatMapStatus: 'draft' | 'approved';
  readonly playbackRate: number;
  readonly startBarIndex?: number;
  readonly endBarIndex?: number;
  readonly contentHash?: string;
}

export interface StoredTakeV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly createdAt: string;
  readonly title: string;
  readonly kitProfileId: string;
  readonly clockMode: ClockMode;
  readonly timeSignature: TimeSignatureTuple;
  readonly subdivisionOverride: SubdivisionGrid | null;
  readonly beatOffset?: number;
  readonly trackRef?: StoredTrackRef;
  readonly t: readonly number[];
  readonly b: readonly number[];
  readonly bpm: readonly number[];
  readonly n: readonly number[];
  readonly v7: readonly number[];
  readonly v14: readonly number[];
  readonly hh: readonly (number | null)[];
}

export type StoredTake = StoredTakeV1;

export interface TakeSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly title: string;
  readonly kitProfileId: string;
  readonly clockMode: ClockMode;
  readonly timeSignature: TimeSignatureTuple;
  readonly subdivisionOverride: SubdivisionGrid | null;
  readonly trackRef?: StoredTrackRef;
  readonly hitCount: number;
  readonly durationSec: number;
  readonly medianBpm: number;
  readonly bpmMin: number;
  readonly bpmMax: number;
  readonly medianMs: number | null;
  readonly iqrMs: number | null;
}

export interface TakesExportBundleV1 {
  readonly schemaVersion: 1;
  readonly exportedAt: string;
  readonly takes: readonly StoredTakeV1[];
}

export type ValidationResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export interface UpdateTakeMetaPatch {
  readonly title?: string;
  readonly subdivisionOverride?: SubdivisionGrid | null;
  readonly beatOffset?: number;
}

export interface StorageRepository {
  saveTake(take: StoredTake): Promise<void>;
  getTake(id: string): Promise<StoredTake | null>;
  listTakes(): Promise<TakeSummary[]>;
  getAllTakes(): Promise<StoredTake[]>;
  updateTakeMeta(id: string, patch: UpdateTakeMetaPatch): Promise<StoredTake | null>;
  deleteTake(id: string): Promise<void>;
  clearAllTakes(): Promise<void>;
  close?(): void;
}

export interface SettingsStore {
  loadClockPreferences(): StoredClockPreferences;
  saveClockPreferences(prefs: StoredClockPreferences): void;
  loadKitPreferences(): StoredKitPreferences;
  saveKitPreferences(prefs: StoredKitPreferences): void;
  loadPracticePreferences(): StoredPracticePreferences;
  savePracticePreferences(prefs: StoredPracticePreferences): void;
  hasSeededDemoTake(): boolean;
  markDemoTakeSeeded(): void;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type RollingWindowSec = 0 | 15 | 30 | 60;

export interface StoredClockPreferences {
  readonly schemaVersion: 1;
  readonly clockMode: ClockMode;
  readonly midiOutputId: string;
  readonly bpm: number;
  readonly timeSignature: TimeSignature;
  readonly subdivision: ClickSubdivision;
  readonly accentDownbeat: boolean;
  readonly volume: number;
  readonly muted: boolean;
  readonly manualOffsetMs: number;
  readonly sinkId: string;
  readonly clickChannelMappings?: Readonly<Record<string, ClickChannelAssignment>>;
  readonly backingChannelMappings?: Readonly<Record<string, ClickChannelAssignment>>;
}

export interface StoredKitPreferences {
  readonly schemaVersion: 1;
  readonly activeProfileId: string;
  readonly syncedHardwareProfile: KitProfile | null;
  readonly noteOverrides: Readonly<Record<string, KitOverrideMap>>;
  readonly groupInclusionOverrides: GroupInclusionOverrides;
}

export interface StoredPracticePreferences {
  readonly schemaVersion: 1;
  readonly targetPreset: TimingTargetPresetId;
  readonly subdivisionMode: SubdivisionMode;
  readonly adaptivePlacement: boolean;
  readonly timingReference: TimingReferenceMode;
  readonly minVelocity: number;
  readonly flamMaxGapMs: number;
  readonly countInEnabled: boolean;
  readonly showHitStrip: boolean;
  readonly showLiveNotation: boolean;
  readonly terminology: NoteTerminology;
  readonly rollingWindowSec: RollingWindowSec;
}

import {
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  type ClickChannelAssignment,
  type ClickSubdivision,
  type ClockMode,
  type TimeSignature,
} from '../clock';
import {
  DEFAULT_TIMING_TARGET_PRESET_ID,
  isTimingTargetPresetId,
  type NoteTerminology,
  type SubdivisionMode,
  type TimingReferenceMode,
} from '../timing';
import type {
  KeyValueStorage,
  RollingWindowSec,
  SettingsStore,
  StoredClockPreferences,
  StoredKitPreferences,
  StoredPracticePreferences,
} from './types';

export const CLOCK_PREFS_STORAGE_KEY = 'drums.clockPrefs.v1';
export const KIT_PREFS_STORAGE_KEY = 'drums.kitPrefs.v1';
export const PRACTICE_PREFS_STORAGE_KEY = 'drums.practicePrefs.v1';
export const DEMO_TAKE_SEEDED_STORAGE_KEY = 'drums.demoTakeSeeded.v1';

export const DEFAULT_CLOCK_PREFERENCES: StoredClockPreferences = {
  schemaVersion: 1,
  clockMode: 'web-audio',
  midiOutputId: '',
  bpm: DEFAULT_BPM,
  timeSignature: DEFAULT_TIME_SIGNATURE,
  subdivision: 1,
  accentDownbeat: false,
  volume: 0.8,
  muted: false,
  manualOffsetMs: 0,
  sinkId: '',
};

export const DEFAULT_KIT_PREFERENCES: StoredKitPreferences = {
  schemaVersion: 1,
  activeProfileId: 'roland-v51-td516',
  syncedHardwareProfile: null,
  noteOverrides: {},
  groupInclusionOverrides: {},
};

export const DEFAULT_PRACTICE_PREFERENCES: StoredPracticePreferences = {
  schemaVersion: 1,
  targetPreset: DEFAULT_TIMING_TARGET_PRESET_ID,
  subdivisionMode: 'auto',
  adaptivePlacement: true,
  timingReference: 'clock',
  minVelocity: 8,
  flamMaxGapMs: 45,
  countInEnabled: false,
  showHitStrip: true,
  showLiveNotation: false,
  terminology: 'uk',
  rollingWindowSec: 30,
};

function isValidClockMode(value: unknown): value is ClockMode {
  return value === 'web-audio' || value === 'midi-clock-out' || value === 'midi-clock-in';
}

function isValidTimeSignature(value: unknown): value is TimeSignature {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { numerator?: unknown; denominator?: unknown };
  const validNum =
    candidate.numerator === 3 ||
    candidate.numerator === 4 ||
    candidate.numerator === 5 ||
    candidate.numerator === 6;
  const validDen = candidate.denominator === 4 || candidate.denominator === 8;
  return validNum && validDen;
}

function isValidSubdivision(value: unknown): value is ClickSubdivision {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 256;
}

function parseClickChannelMappings(
  raw: unknown,
): Readonly<Record<string, ClickChannelAssignment>> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, ClickChannelAssignment> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || typeof value !== 'object' || value === null || Array.isArray(value)) {
      continue;
    }
    const candidate = value as {
      mode?: unknown;
      left?: unknown;
      right?: unknown;
      channel?: unknown;
    };
    if (
      candidate.mode === 'stereo' &&
      isNonNegativeInt(candidate.left) &&
      isNonNegativeInt(candidate.right)
    ) {
      out[key] = { mode: 'stereo', left: candidate.left, right: candidate.right };
      count += 1;
    } else if (candidate.mode === 'mono' && isNonNegativeInt(candidate.channel)) {
      out[key] = { mode: 'mono', channel: candidate.channel };
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function isValidSubdivisionMode(value: unknown): value is SubdivisionMode {
  return (
    value === 'auto' || value === 1 || value === 2 || value === 3 || value === 4 || value === 6
  );
}

function isValidTerminology(value: unknown): value is NoteTerminology {
  return value === 'uk' || value === 'us';
}

function isValidTimingReference(value: unknown): value is TimingReferenceMode {
  return value === 'clock' || value === 'adaptive';
}

function isValidRollingWindow(value: unknown): value is RollingWindowSec {
  return value === 0 || value === 15 || value === 30 || value === 60;
}

function getDefaultStorage(): KeyValueStorage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export class LocalStorageSettingsStore implements SettingsStore {
  private readonly storage: KeyValueStorage | null;

  constructor(storage?: KeyValueStorage) {
    this.storage = storage ?? getDefaultStorage();
  }

  private readJson(key: string): Record<string, unknown> | null {
    if (!this.storage) {
      return null;
    }
    try {
      const raw = this.storage.getItem(key);
      if (!raw) {
        return null;
      }
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.schemaVersion !== 1) {
        return null;
      }
      return obj;
    } catch {
      return null;
    }
  }

  private writeJson(key: string, value: unknown): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }

  loadClockPreferences(): StoredClockPreferences {
    const obj = this.readJson(CLOCK_PREFS_STORAGE_KEY);
    if (!obj) {
      return DEFAULT_CLOCK_PREFERENCES;
    }
    const clickChannelMappings = parseClickChannelMappings(obj.clickChannelMappings);
    const backingChannelMappings = parseClickChannelMappings(obj.backingChannelMappings);
    return {
      schemaVersion: 1,
      clockMode: isValidClockMode(obj.clockMode)
        ? obj.clockMode
        : DEFAULT_CLOCK_PREFERENCES.clockMode,
      midiOutputId:
        typeof obj.midiOutputId === 'string'
          ? obj.midiOutputId
          : DEFAULT_CLOCK_PREFERENCES.midiOutputId,
      bpm: typeof obj.bpm === 'number' ? clampBpm(obj.bpm) : DEFAULT_CLOCK_PREFERENCES.bpm,
      timeSignature: isValidTimeSignature(obj.timeSignature)
        ? obj.timeSignature
        : DEFAULT_CLOCK_PREFERENCES.timeSignature,
      subdivision: isValidSubdivision(obj.subdivision)
        ? obj.subdivision
        : DEFAULT_CLOCK_PREFERENCES.subdivision,
      accentDownbeat:
        typeof obj.accentDownbeat === 'boolean'
          ? obj.accentDownbeat
          : DEFAULT_CLOCK_PREFERENCES.accentDownbeat,
      volume:
        typeof obj.volume === 'number' && Number.isFinite(obj.volume)
          ? Math.max(0, Math.min(1, obj.volume))
          : DEFAULT_CLOCK_PREFERENCES.volume,
      muted: typeof obj.muted === 'boolean' ? obj.muted : DEFAULT_CLOCK_PREFERENCES.muted,
      manualOffsetMs:
        typeof obj.manualOffsetMs === 'number' && Number.isFinite(obj.manualOffsetMs)
          ? Math.max(-250, Math.min(250, obj.manualOffsetMs))
          : DEFAULT_CLOCK_PREFERENCES.manualOffsetMs,
      sinkId: typeof obj.sinkId === 'string' ? obj.sinkId : DEFAULT_CLOCK_PREFERENCES.sinkId,
      ...(clickChannelMappings ? { clickChannelMappings } : {}),
      ...(backingChannelMappings ? { backingChannelMappings } : {}),
    };
  }

  saveClockPreferences(prefs: StoredClockPreferences): void {
    this.writeJson(CLOCK_PREFS_STORAGE_KEY, prefs);
  }

  loadKitPreferences(): StoredKitPreferences {
    const obj = this.readJson(KIT_PREFS_STORAGE_KEY) as Partial<StoredKitPreferences> | null;
    if (!obj) {
      return DEFAULT_KIT_PREFERENCES;
    }
    return {
      schemaVersion: 1,
      activeProfileId:
        typeof obj.activeProfileId === 'string'
          ? obj.activeProfileId
          : DEFAULT_KIT_PREFERENCES.activeProfileId,
      syncedHardwareProfile:
        obj.syncedHardwareProfile && typeof obj.syncedHardwareProfile === 'object'
          ? obj.syncedHardwareProfile
          : null,
      noteOverrides:
        obj.noteOverrides && typeof obj.noteOverrides === 'object' ? obj.noteOverrides : {},
      groupInclusionOverrides:
        obj.groupInclusionOverrides && typeof obj.groupInclusionOverrides === 'object'
          ? obj.groupInclusionOverrides
          : {},
    };
  }

  saveKitPreferences(prefs: StoredKitPreferences): void {
    this.writeJson(KIT_PREFS_STORAGE_KEY, prefs);
  }

  loadPracticePreferences(): StoredPracticePreferences {
    const obj = this.readJson(PRACTICE_PREFS_STORAGE_KEY);
    if (!obj) {
      return DEFAULT_PRACTICE_PREFERENCES;
    }
    return {
      schemaVersion: 1,
      targetPreset: isTimingTargetPresetId(obj.targetPreset)
        ? obj.targetPreset
        : DEFAULT_PRACTICE_PREFERENCES.targetPreset,
      subdivisionMode: isValidSubdivisionMode(obj.subdivisionMode)
        ? obj.subdivisionMode
        : DEFAULT_PRACTICE_PREFERENCES.subdivisionMode,
      adaptivePlacement:
        typeof obj.adaptivePlacement === 'boolean'
          ? obj.adaptivePlacement
          : DEFAULT_PRACTICE_PREFERENCES.adaptivePlacement,
      timingReference: isValidTimingReference(obj.timingReference)
        ? obj.timingReference
        : DEFAULT_PRACTICE_PREFERENCES.timingReference,
      minVelocity:
        typeof obj.minVelocity === 'number' && Number.isFinite(obj.minVelocity)
          ? Math.max(0, Math.min(40, Math.round(obj.minVelocity)))
          : DEFAULT_PRACTICE_PREFERENCES.minVelocity,
      flamMaxGapMs:
        typeof obj.flamMaxGapMs === 'number' && Number.isFinite(obj.flamMaxGapMs)
          ? Math.max(15, Math.min(80, Math.round(obj.flamMaxGapMs)))
          : DEFAULT_PRACTICE_PREFERENCES.flamMaxGapMs,
      countInEnabled:
        typeof obj.countInEnabled === 'boolean'
          ? obj.countInEnabled
          : DEFAULT_PRACTICE_PREFERENCES.countInEnabled,
      showHitStrip:
        typeof obj.showHitStrip === 'boolean'
          ? obj.showHitStrip
          : DEFAULT_PRACTICE_PREFERENCES.showHitStrip,
      showLiveNotation:
        typeof obj.showLiveNotation === 'boolean'
          ? obj.showLiveNotation
          : DEFAULT_PRACTICE_PREFERENCES.showLiveNotation,
      terminology: isValidTerminology(obj.terminology)
        ? obj.terminology
        : DEFAULT_PRACTICE_PREFERENCES.terminology,
      rollingWindowSec: isValidRollingWindow(obj.rollingWindowSec)
        ? obj.rollingWindowSec
        : DEFAULT_PRACTICE_PREFERENCES.rollingWindowSec,
    };
  }

  savePracticePreferences(prefs: StoredPracticePreferences): void {
    this.writeJson(PRACTICE_PREFS_STORAGE_KEY, prefs);
  }

  hasSeededDemoTake(): boolean {
    if (!this.storage) {
      return false;
    }
    try {
      return this.storage.getItem(DEMO_TAKE_SEEDED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  markDemoTakeSeeded(): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(DEMO_TAKE_SEEDED_STORAGE_KEY, '1');
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }
}

export const defaultSettingsStore = new LocalStorageSettingsStore();

export function loadClockPreferences(): StoredClockPreferences {
  return defaultSettingsStore.loadClockPreferences();
}

export function saveClockPreferences(prefs: StoredClockPreferences): void {
  defaultSettingsStore.saveClockPreferences(prefs);
}

export function loadKitPreferences(): StoredKitPreferences {
  return defaultSettingsStore.loadKitPreferences();
}

export function saveKitPreferences(prefs: StoredKitPreferences): void {
  defaultSettingsStore.saveKitPreferences(prefs);
}

export function loadPracticePreferences(): StoredPracticePreferences {
  return defaultSettingsStore.loadPracticePreferences();
}

export function savePracticePreferences(prefs: StoredPracticePreferences): void {
  defaultSettingsStore.savePracticePreferences(prefs);
}

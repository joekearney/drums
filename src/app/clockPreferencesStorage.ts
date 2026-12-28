import {
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  type ClickSubdivision,
  type TimeSignature,
} from '../core/clock';

const STORAGE_KEY = 'drums.clockPrefs.v1';

export interface StoredClockPreferences {
  readonly schemaVersion: 1;
  readonly bpm: number;
  readonly timeSignature: TimeSignature;
  readonly subdivision: ClickSubdivision;
  readonly accentDownbeat: boolean;
  readonly volume: number;
  readonly muted: boolean;
  readonly manualOffsetMs: number;
  readonly sinkId: string;
}

export const DEFAULT_CLOCK_PREFERENCES: StoredClockPreferences = {
  schemaVersion: 1,
  bpm: DEFAULT_BPM,
  timeSignature: DEFAULT_TIME_SIGNATURE,
  subdivision: 1,
  accentDownbeat: false,
  volume: 0.8,
  muted: false,
  manualOffsetMs: 0,
  sinkId: '',
};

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

export function loadClockPreferences(): StoredClockPreferences {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_CLOCK_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return DEFAULT_CLOCK_PREFERENCES;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { schemaVersion?: unknown }).schemaVersion !== 1
    ) {
      return DEFAULT_CLOCK_PREFERENCES;
    }
    const obj = parsed as Partial<StoredClockPreferences>;
    return {
      schemaVersion: 1,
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
    };
  } catch {
    return DEFAULT_CLOCK_PREFERENCES;
  }
}

export function saveClockPreferences(prefs: StoredClockPreferences): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

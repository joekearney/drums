import type { NoteTerminology, SubdivisionMode } from '../core/timing';

export type RollingWindowSec = 0 | 15 | 30 | 60;

const STORAGE_KEY = 'drums.practicePrefs.v1';

export interface StoredPracticePreferences {
  readonly schemaVersion: 1;
  readonly subdivisionMode: SubdivisionMode;
  readonly countInEnabled: boolean;
  readonly showHitStrip: boolean;
  readonly terminology: NoteTerminology;
  readonly rollingWindowSec: RollingWindowSec;
  readonly showLegend: boolean;
}

export const DEFAULT_PRACTICE_PREFERENCES: StoredPracticePreferences = {
  schemaVersion: 1,
  subdivisionMode: 'auto',
  countInEnabled: false,
  showHitStrip: true,
  terminology: 'uk',
  rollingWindowSec: 30,
  showLegend: false,
};

function isValidSubdivisionMode(value: unknown): value is SubdivisionMode {
  return (
    value === 'auto' || value === 1 || value === 2 || value === 3 || value === 4 || value === 6
  );
}

function isValidTerminology(value: unknown): value is NoteTerminology {
  return value === 'uk' || value === 'us';
}

function isValidRollingWindow(value: unknown): value is RollingWindowSec {
  return value === 0 || value === 15 || value === 30 || value === 60;
}

export function loadPracticePreferences(): StoredPracticePreferences {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_PRACTICE_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return DEFAULT_PRACTICE_PREFERENCES;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { schemaVersion?: unknown }).schemaVersion !== 1
    ) {
      return DEFAULT_PRACTICE_PREFERENCES;
    }
    const obj = parsed as Partial<StoredPracticePreferences>;
    return {
      schemaVersion: 1,
      subdivisionMode: isValidSubdivisionMode(obj.subdivisionMode)
        ? obj.subdivisionMode
        : DEFAULT_PRACTICE_PREFERENCES.subdivisionMode,
      countInEnabled:
        typeof obj.countInEnabled === 'boolean'
          ? obj.countInEnabled
          : DEFAULT_PRACTICE_PREFERENCES.countInEnabled,
      showHitStrip:
        typeof obj.showHitStrip === 'boolean'
          ? obj.showHitStrip
          : DEFAULT_PRACTICE_PREFERENCES.showHitStrip,
      terminology: isValidTerminology(obj.terminology)
        ? obj.terminology
        : DEFAULT_PRACTICE_PREFERENCES.terminology,
      rollingWindowSec: isValidRollingWindow(obj.rollingWindowSec)
        ? obj.rollingWindowSec
        : DEFAULT_PRACTICE_PREFERENCES.rollingWindowSec,
      showLegend:
        typeof obj.showLegend === 'boolean'
          ? obj.showLegend
          : DEFAULT_PRACTICE_PREFERENCES.showLegend,
    };
  } catch {
    return DEFAULT_PRACTICE_PREFERENCES;
  }
}

export function savePracticePreferences(prefs: StoredPracticePreferences): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

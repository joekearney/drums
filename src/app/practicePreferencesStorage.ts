import type { SubdivisionMode } from '../core/timing';

const STORAGE_KEY = 'drums.practicePrefs.v1';

export interface StoredPracticePreferences {
  readonly schemaVersion: 1;
  readonly subdivisionMode: SubdivisionMode;
  readonly countInEnabled: boolean;
}

export const DEFAULT_PRACTICE_PREFERENCES: StoredPracticePreferences = {
  schemaVersion: 1,
  subdivisionMode: 'auto',
  countInEnabled: false,
};

function isValidSubdivisionMode(value: unknown): value is SubdivisionMode {
  return (
    value === 'auto' || value === 1 || value === 2 || value === 3 || value === 4 || value === 6
  );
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

import type { GroupInclusionOverrides, KitOverrideMap, KitProfile } from '../core/kit';

const STORAGE_KEY = 'drums.kitPrefs.v1';

export interface StoredKitPreferences {
  readonly schemaVersion: 1;
  readonly activeProfileId: string;
  readonly syncedHardwareProfile: KitProfile | null;
  readonly noteOverrides: Readonly<Record<string, KitOverrideMap>>;
  readonly groupInclusionOverrides: GroupInclusionOverrides;
}

export const DEFAULT_KIT_PREFERENCES: StoredKitPreferences = {
  schemaVersion: 1,
  activeProfileId: 'roland-v51-td516',
  syncedHardwareProfile: null,
  noteOverrides: {},
  groupInclusionOverrides: {},
};

export function loadKitPreferences(): StoredKitPreferences {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_KIT_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return DEFAULT_KIT_PREFERENCES;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { schemaVersion?: unknown }).schemaVersion !== 1
    ) {
      return DEFAULT_KIT_PREFERENCES;
    }
    const obj = parsed as Partial<StoredKitPreferences>;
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
  } catch {
    return DEFAULT_KIT_PREFERENCES;
  }
}

export function saveKitPreferences(prefs: StoredKitPreferences): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

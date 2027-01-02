import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLOCK_PREFERENCES,
  DEFAULT_KIT_PREFERENCES,
  DEFAULT_PRACTICE_PREFERENCES,
  DEMO_TAKE,
} from '../core/storage';
import { createWebPlatform } from './webPlatform';

describe('createWebPlatform (Node/headless environment)', () => {
  it('reports web capabilities gracefully when browser APIs are absent', () => {
    const platform = createWebPlatform();
    expect(platform.capabilities).toEqual({
      kind: 'web',
      supportsAudioOutputSelection: false,
      supportsWakeLock: false,
      multiChannelAudio: false,
      supportsBackingTrack: true,
      supportsLocalStemCache: false,
      supportsPlexCatalog: false,
    });
    expect(platform.wakeLock.supported).toBe(false);
    expect(platform.audioOutputs.supportsOutputSelection()).toBe(false);
  });

  it('handles missing mediaDevices and wakeLock without throwing', async () => {
    const platform = createWebPlatform();
    await expect(platform.audioOutputs.listOutputs()).resolves.toEqual([]);

    const unsub = platform.audioOutputs.subscribeDeviceChange(() => {});
    expect(typeof unsub).toBe('function');
    expect(() => unsub()).not.toThrow();

    const release = await platform.wakeLock.acquire();
    await expect(release()).resolves.toBeUndefined();
  });

  it('falls back to InMemorySessionStore when IndexedDB is unavailable', async () => {
    const platform = createWebPlatform();
    const handleA = platform.createTakeStorage();
    const handleB = platform.createTakeStorage();

    expect(handleA.mode).toBe('memory');
    expect(handleA.unavailableReason).toBeTruthy();
    expect(handleA.repo).not.toBe(handleB.repo);

    await handleA.repo.saveTake(DEMO_TAKE);
    const list = await handleA.repo.listTakes();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(DEMO_TAKE.id);
    expect(() => handleA.repo.close?.()).not.toThrow();
  });

  it('creates fresh instances per factory call for StrictMode safety', () => {
    const platform = createWebPlatform();

    const t1 = platform.createMidiTransport();
    const t2 = platform.createMidiTransport();
    expect(t1).not.toBe(t2);

    const c1 = platform.createAudioClock();
    const c2 = platform.createAudioClock();
    expect(c1).not.toBe(c2);
    expect(typeof c1.setSinkId).toBe('function');
    c1.dispose?.();
    c2.dispose?.();

    const s1 = platform.createDrumSynth();
    const s2 = platform.createDrumSynth();
    expect(s1).not.toBe(s2);
    expect(typeof s1.setSinkId).toBe('function');
    s1.dispose();
    s2.dispose();
  });

  it('returns default preferences safely when localStorage is unavailable', () => {
    const platform = createWebPlatform();
    expect(platform.settings.loadClockPreferences()).toEqual(DEFAULT_CLOCK_PREFERENCES);
    expect(platform.settings.loadKitPreferences()).toEqual(DEFAULT_KIT_PREFERENCES);
    expect(platform.settings.loadPracticePreferences()).toEqual(DEFAULT_PRACTICE_PREFERENCES);
    expect(platform.settings.hasSeededDemoTake()).toBe(false);
    expect(() => platform.settings.markDemoTakeSeeded()).not.toThrow();
  });

  it('provides a safe non-extracting TrackLibraryService fallback on web', async () => {
    const platform = createWebPlatform();
    expect(platform.trackLibrary.supportsLocalExtraction).toBe(false);
    await expect(platform.trackLibrary.listTracks()).resolves.toEqual([]);
    await expect(platform.trackLibrary.pickAndImportLocalFile()).resolves.toBeNull();
    await expect(platform.trackLibrary.readPeaks('trk-missing')).resolves.toBeNull();
    await expect(
      platform.trackLibrary.startStemSeparation('trk-missing', 'quality'),
    ).rejects.toThrow(/macOS desktop app/);
    const unsub = platform.trackLibrary.subscribeJobs(() => {});
    expect(() => unsub()).not.toThrow();
  });

  it('provides a non-connected PlexCatalogService stub on web', async () => {
    const platform = createWebPlatform();
    expect(platform.plexCatalog.supported).toBe(false);
    const state = await platform.plexCatalog.getConnectionState();
    expect(state.authStatus).toBe('signed-out');
    await expect(platform.plexCatalog.listServers()).resolves.toEqual([]);
    await expect(platform.plexCatalog.listMusicLibraries()).resolves.toEqual([]);
    await expect(platform.plexCatalog.search('miles')).resolves.toEqual({
      artists: [],
      albums: [],
      tracks: [],
    });
    await expect(platform.plexCatalog.listArtists()).resolves.toEqual({
      items: [],
      totalSize: 0,
      offset: 0,
    });
    await expect(platform.plexCatalog.disconnect()).resolves.toBeUndefined();
    await expect(platform.plexCatalog.startPinAuth()).rejects.toThrow(/macOS desktop app/);
    await expect(platform.plexCatalog.importTrack('42')).rejects.toThrow(/macOS desktop app/);
  });
});

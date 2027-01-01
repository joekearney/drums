import { describe, expect, it } from 'vitest';
import type { RawBeatHit } from '../timing';
import {
  CLOCK_PREFS_STORAGE_KEY,
  DEFAULT_CLOCK_PREFERENCES,
  DEFAULT_KIT_PREFERENCES,
  DEFAULT_PRACTICE_PREFERENCES,
  DEMO_TAKE,
  DEMO_TAKE_ID,
  DEMO_TAKE_SEEDED_STORAGE_KEY,
  InMemorySessionStore,
  IndexedDbSessionStore,
  KIT_PREFS_STORAGE_KEY,
  LocalStorageSettingsStore,
  PRACTICE_PREFS_STORAGE_KEY,
  decodeColumnsToRawHits,
  encodeRawHitsToColumns,
  ensureDemoTakeSeeded,
  exportTakeToJson,
  exportTakesBundleToJson,
  generateTakeTitle,
  importTakesFromJson,
  summarizeTake,
  validateStoredTake,
  type KeyValueStorage,
  type StoredTake,
} from './index';

function makeTake(overrides?: Partial<StoredTake>): StoredTake {
  return {
    schemaVersion: 1,
    id: 'take-1',
    createdAt: '2026-12-28T13:30:00.000Z',
    title: 'Semiquaver @ 120 bpm',
    kitProfileId: 'roland-v51-td516',
    clockMode: 'web-audio',
    timeSignature: [4, 4],
    subdivisionOverride: null,
    t: [1012.4, 1510.9, 2005.1],
    b: [0.024, 1.021, 2.01],
    bpm: [120, 120, 120],
    n: [36, 38, 26],
    v7: [92, 108, 74],
    v14: [11812, 13864, 9493],
    hh: [85, 85, null],
    ...overrides,
  };
}

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Minimal spec-faithful fake IDBFactory for exercising IndexedDbSessionStore in Node.
 */
function createFakeIdbFactory(): IDBFactory {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, unknown>;
          indexes: Set<string>;
        }
      >;
    }
  >();

  function schedule(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeFakeRequest<T>(executor: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => unknown) | null,
      onerror: null as ((ev: Event) => unknown) | null,
    };
    schedule(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req } as unknown as Event);
      } catch (err) {
        req.error = (err instanceof Error ? err : new Error(String(err))) as DOMException;
        req.onerror?.({ target: req } as unknown as Event);
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  const factory = {
    open(name: string, version = 1) {
      let dbState = databases.get(name);
      const needsUpgrade = !dbState || dbState.version < version;
      if (!dbState) {
        dbState = { version, stores: new Map() };
        databases.set(name, dbState);
      } else if (needsUpgrade) {
        dbState.version = version;
      }

      const activeDbState = dbState;

      const fakeDb = {
        get objectStoreNames() {
          const names = Array.from(activeDbState.stores.keys());
          return {
            contains: (storeName: string) => activeDbState.stores.has(storeName),
            length: names.length,
          } as unknown as DOMStringList;
        },
        createObjectStore(storeName: string, options?: IDBObjectStoreParameters) {
          const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : 'id';
          const storeState = {
            keyPath,
            records: new Map<string, unknown>(),
            indexes: new Set<string>(),
          };
          activeDbState.stores.set(storeName, storeState);
          return {
            createIndex(indexName: string) {
              storeState.indexes.add(indexName);
              return {} as IDBIndex;
            },
          } as unknown as IDBObjectStore;
        },
        transaction(storeName: string) {
          const storeState = activeDbState.stores.get(storeName);
          if (!storeState) {
            throw new Error(`Unknown object store: ${storeName}`);
          }
          let pending = 0;
          let txCompleted = false;
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((ev: Event) => unknown) | null,
            onerror: null as ((ev: Event) => unknown) | null,
            onabort: null as ((ev: Event) => unknown) | null,
            objectStore() {
              const track = <T>(exec: () => T): IDBRequest<T> => {
                pending += 1;
                const r = makeFakeRequest(exec);
                const origSuccess = r.onsuccess;
                const finalize = () => {
                  pending -= 1;
                  if (pending === 0 && !txCompleted) {
                    txCompleted = true;
                    schedule(() => {
                      tx.oncomplete?.({ target: tx } as unknown as Event);
                    });
                  }
                };
                schedule(() => {
                  if (r.error) {
                    tx.error = r.error;
                    tx.onerror?.({ target: tx } as unknown as Event);
                  } else {
                    finalize();
                  }
                });
                void origSuccess;
                return r;
              };

              return {
                put(value: unknown) {
                  return track(() => {
                    const obj = value as Record<string, unknown>;
                    const key = String(obj[storeState.keyPath]);
                    storeState.records.set(key, cloneValue(value));
                    return key;
                  });
                },
                get(key: IDBValidKey) {
                  return track(() => {
                    const found = storeState.records.get(String(key));
                    return found !== undefined ? cloneValue(found) : undefined;
                  });
                },
                getAll() {
                  return track(() =>
                    Array.from(storeState.records.values()).map((v) => cloneValue(v)),
                  );
                },
                delete(key: IDBValidKey) {
                  return track(() => {
                    storeState.records.delete(String(key));
                    return undefined;
                  });
                },
                clear() {
                  return track(() => {
                    storeState.records.clear();
                    return undefined;
                  });
                },
              } as unknown as IDBObjectStore;
            },
          };

          // Ensure transactions with 0 requests still complete.
          schedule(() => {
            if (pending === 0 && !txCompleted) {
              txCompleted = true;
              tx.oncomplete?.({ target: tx } as unknown as Event);
            }
          });

          return tx as unknown as IDBTransaction;
        },
        close() {
          // noop
        },
      };

      const openReq = {
        result: fakeDb as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => unknown) | null,
        onsuccess: null as ((ev: Event) => unknown) | null,
        onerror: null as ((ev: Event) => unknown) | null,
      };

      schedule(() => {
        if (needsUpgrade) {
          openReq.onupgradeneeded?.({ target: openReq } as unknown as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.({ target: openReq } as unknown as Event);
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  };

  return factory as unknown as IDBFactory;
}

describe('schema encoding, validation & JSON export/import', () => {
  it('round-trips raw hits through columnar encoding and JSON export/import', () => {
    const rawHits: RawBeatHit[] = [
      {
        timestampMs: 1012.456,
        beatPosition: 0.02419,
        bpmAtHit: 120.5,
        midiNote: 36,
        velocity7: 92,
        velocity14: 11812,
        hiHatCc4: 85,
      },
      {
        timestampMs: 1510.912,
        beatPosition: 1.02104,
        bpmAtHit: 120.5,
        midiNote: 38,
        velocity7: 108,
        velocity14: 13864,
        hiHatCc4: null,
      },
    ];

    const cols = encodeRawHitsToColumns(rawHits);
    const take = makeTake({ ...cols, title: generateTakeTitle(rawHits, 4, 'uk') });
    expect(take.title).toBe('Semiquaver @ 121 bpm');

    const decoded = decodeColumnsToRawHits(take);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.timestampMs).toBeCloseTo(1012.46, 2);
    expect(decoded[0]?.beatPosition).toBeCloseTo(0.0242, 4);
    expect(decoded[0]?.midiNote).toBe(36);
    expect(decoded[0]?.velocity14).toBe(11812);
    expect(decoded[1]?.hiHatCc4).toBeNull();

    const singleJson = exportTakeToJson(take);
    const importedSingle = importTakesFromJson(singleJson);
    expect(importedSingle.ok).toBe(true);
    if (importedSingle.ok) {
      expect(importedSingle.value).toEqual([take]);
    }

    const secondTake = makeTake({
      id: 'take-2',
      createdAt: '2026-12-28T14:00:00.000Z',
      title: 'Triplets @ 90 bpm',
    });
    const bundleJson = exportTakesBundleToJson([take, secondTake]);
    const importedBundle = importTakesFromJson(bundleJson);
    expect(importedBundle.ok).toBe(true);
    if (importedBundle.ok) {
      expect(importedBundle.value).toHaveLength(2);
      expect(importedBundle.value[1]?.id).toBe('take-2');
    }

    const arrayImported = importTakesFromJson(JSON.stringify([take, secondTake]));
    expect(arrayImported.ok).toBe(true);
    if (arrayImported.ok) {
      expect(arrayImported.value).toHaveLength(2);
    }
  });

  it('rejects corrupt JSON, wrong schemaVersion, mismatched columns, and invalid values', () => {
    expect(importTakesFromJson('{not json').ok).toBe(false);
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), schemaVersion: 2 })).ok).toBe(false);
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), id: '' })).ok).toBe(false);
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), createdAt: 'nope' })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), clockMode: 'invalid' })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), timeSignature: [7, 4] })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), subdivisionOverride: 5 })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), n: [36, 38] })).ok).toBe(false);
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), bpm: [0, 120, 120] })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), n: [128, 38, 26] })).ok).toBe(false);
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), v7: [-1, 108, 74] })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), v14: [20000, 0, 0] })).ok).toBe(
      false,
    );
    expect(importTakesFromJson(JSON.stringify({ ...makeTake(), hh: [200, 85, null] })).ok).toBe(
      false,
    );
    expect(
      importTakesFromJson(
        JSON.stringify({ schemaVersion: 1, exportedAt: '2026-12-28T00:00:00.000Z', takes: [] }),
      ).ok,
    ).toBe(false);
    expect(importTakesFromJson('[]').ok).toBe(false);
    expect(validateStoredTake(null).ok).toBe(false);
  });
});

describe('IndexedDbSessionStore & InMemorySessionStore CRUD', () => {
  it.each([
    [
      'IndexedDbSessionStore',
      () => new IndexedDbSessionStore({ dbName: 'test-db', idbFactory: createFakeIdbFactory() }),
    ],
    ['InMemorySessionStore', () => new InMemorySessionStore()],
  ])(
    '%s supports full CRUD, newest-first ordering, metadata updates, and validation',
    async (_name, makeStore) => {
      const store = makeStore();
      const older = makeTake({
        id: 'older',
        createdAt: '2026-12-28T10:00:00.000Z',
        title: 'Older take',
      });
      const newer = makeTake({
        id: 'newer',
        createdAt: '2026-12-28T12:00:00.000Z',
        title: 'Newer take',
        bpm: [100, 120, 140],
      });

      await store.saveTake(older);
      await store.saveTake(newer);

      const list = await store.listTakes();
      expect(list.map((s) => s.id)).toEqual(['newer', 'older']);
      expect(list[0]?.hitCount).toBe(3);
      expect(list[0]?.medianBpm).toBe(120);
      expect(list[0]?.bpmMin).toBe(100);
      expect(list[0]?.bpmMax).toBe(140);
      expect(list[0]?.durationSec).toBeCloseTo(0.99, 2);
      expect(typeof list[0]?.medianMs).toBe('number');
      expect(typeof list[0]?.iqrMs).toBe('number');
      expect(list[0]?.medianMs).toBeCloseTo(10.5, 1);
      expect(list[0]?.iqrMs).toBeCloseTo(5.06, 1);

      const fetched = await store.getTake('older');
      expect(fetched).toEqual(older);
      expect(await store.getTake('missing')).toBeNull();

      const updated = await store.updateTakeMeta('older', {
        title: 'Renamed groove',
        subdivisionOverride: 3,
      });
      expect(updated?.title).toBe('Renamed groove');
      expect(updated?.subdivisionOverride).toBe(3);
      expect((await store.getTake('older'))?.title).toBe('Renamed groove');
      expect(await store.updateTakeMeta('missing', { title: 'x' })).toBeNull();

      const invalid = { ...makeTake({ id: 'bad' }), schemaVersion: 99 } as unknown as StoredTake;
      await expect(store.saveTake(invalid)).rejects.toThrow(/invalid take/i);

      await store.deleteTake('newer');
      expect((await store.listTakes()).map((s) => s.id)).toEqual(['older']);

      await store.clearAllTakes();
      expect(await store.listTakes()).toEqual([]);
    },
  );
});

describe('LocalStorageSettingsStore', () => {
  it('saves, loads, and safely falls back on missing or corrupt preferences', () => {
    const kv = createMemoryKv();
    const store = new LocalStorageSettingsStore(kv);

    expect(store.loadClockPreferences()).toEqual(DEFAULT_CLOCK_PREFERENCES);
    expect(store.loadKitPreferences()).toEqual(DEFAULT_KIT_PREFERENCES);
    expect(store.loadPracticePreferences()).toEqual(DEFAULT_PRACTICE_PREFERENCES);

    store.saveClockPreferences({
      ...DEFAULT_CLOCK_PREFERENCES,
      clockMode: 'midi-clock-out',
      midiOutputId: 'v51-out',
      bpm: 132,
      accentDownbeat: true,
      volume: 0.5,
    });
    expect(store.loadClockPreferences().clockMode).toBe('midi-clock-out');
    expect(store.loadClockPreferences().midiOutputId).toBe('v51-out');
    expect(store.loadClockPreferences().bpm).toBe(132);
    expect(store.loadClockPreferences().accentDownbeat).toBe(true);
    expect(store.loadClockPreferences().volume).toBe(0.5);

    // Legacy drums.clockPrefs.v1 without clockMode / midiOutputId loads cleanly with defaults.
    kv.setItem(
      CLOCK_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        bpm: 110,
        timeSignature: { numerator: 4, denominator: 4 },
        subdivision: 1,
        accentDownbeat: false,
        volume: 0.7,
        muted: false,
        manualOffsetMs: 0,
        sinkId: '',
      }),
    );
    const legacyPrefs = store.loadClockPreferences();
    expect(legacyPrefs.clockMode).toBe('web-audio');
    expect(legacyPrefs.midiOutputId).toBe('');
    expect(legacyPrefs.bpm).toBe(110);

    // Invalid clockMode falls back safely to 'web-audio'.
    kv.setItem(
      CLOCK_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLOCK_PREFERENCES, clockMode: 'bogus-clock' }),
    );
    expect(store.loadClockPreferences().clockMode).toBe('web-audio');

    store.saveKitPreferences({
      ...DEFAULT_KIT_PREFERENCES,
      activeProfileId: 'general-midi-drums',
      groupInclusionOverrides: { 'hihat-foot': true },
    });
    expect(store.loadKitPreferences().activeProfileId).toBe('general-midi-drums');
    expect(store.loadKitPreferences().groupInclusionOverrides['hihat-foot']).toBe(true);

    store.savePracticePreferences({
      ...DEFAULT_PRACTICE_PREFERENCES,
      terminology: 'us',
      rollingWindowSec: 60,
      subdivisionMode: 3,
      showLiveNotation: true,
    });
    expect(store.loadPracticePreferences().terminology).toBe('us');
    expect(store.loadPracticePreferences().rollingWindowSec).toBe(60);
    expect(store.loadPracticePreferences().subdivisionMode).toBe(3);
    expect(store.loadPracticePreferences().showLiveNotation).toBe(true);

    // Legacy drums.practicePrefs.v1 without showLiveNotation defaults safely to false.
    kv.setItem(
      PRACTICE_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        subdivisionMode: 'auto',
        countInEnabled: false,
        showHitStrip: true,
        terminology: 'uk',
        rollingWindowSec: 30,
      }),
    );
    expect(store.loadPracticePreferences().showLiveNotation).toBe(false);
    expect(store.loadPracticePreferences().adaptivePlacement).toBe(true);
    expect(store.loadPracticePreferences().timingReference).toBe('clock');
    expect(store.loadPracticePreferences().targetPreset).toBe('standard');
    expect(store.loadPracticePreferences().minVelocity).toBe(8);
    expect(store.loadPracticePreferences().flamMaxGapMs).toBe(45);

    store.savePracticePreferences({
      ...DEFAULT_PRACTICE_PREFERENCES,
      adaptivePlacement: false,
      timingReference: 'adaptive',
      targetPreset: 'beginner',
      minVelocity: 12,
      flamMaxGapMs: 55,
    });
    expect(store.loadPracticePreferences().adaptivePlacement).toBe(false);
    expect(store.loadPracticePreferences().timingReference).toBe('adaptive');
    expect(store.loadPracticePreferences().targetPreset).toBe('beginner');
    expect(store.loadPracticePreferences().minVelocity).toBe(12);
    expect(store.loadPracticePreferences().flamMaxGapMs).toBe(55);

    kv.setItem(
      PRACTICE_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        timingReference: 'invalid-ref',
        minVelocity: 99,
        flamMaxGapMs: 5,
      }),
    );
    expect(store.loadPracticePreferences().timingReference).toBe('clock');
    expect(store.loadPracticePreferences().minVelocity).toBe(40);
    expect(store.loadPracticePreferences().flamMaxGapMs).toBe(15);

    store.savePracticePreferences({
      ...DEFAULT_PRACTICE_PREFERENCES,
      targetPreset: 'studio',
    });
    expect(store.loadPracticePreferences().targetPreset).toBe('studio');

    kv.setItem(
      PRACTICE_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        targetPreset: 'invalid-level',
      }),
    );
    expect(store.loadPracticePreferences().targetPreset).toBe('standard');

    // Corrupt entries should fall back cleanly to defaults.
    kv.setItem(CLOCK_PREFS_STORAGE_KEY, '{bad json');
    kv.setItem(KIT_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 2 }));
    kv.setItem(
      PRACTICE_PREFS_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, rollingWindowSec: 999, terminology: 'fr' }),
    );
    expect(store.loadClockPreferences()).toEqual(DEFAULT_CLOCK_PREFERENCES);
    expect(store.loadKitPreferences()).toEqual(DEFAULT_KIT_PREFERENCES);
    expect(store.loadPracticePreferences()).toEqual(DEFAULT_PRACTICE_PREFERENCES);
  });

  it('validates DEMO_TAKE and seeds it once as the oldest history entry', async () => {
    const validated = validateStoredTake(DEMO_TAKE);
    expect(validated.ok).toBe(true);
    expect(DEMO_TAKE.id).toBe(DEMO_TAKE_ID);
    expect(DEMO_TAKE.createdAt).toBe('2020-01-01T00:00:00.000Z');
    expect(DEMO_TAKE.kitProfileId).toBe('roland-v51-td516');
    expect(DEMO_TAKE.beatOffset).toBe(4);
    expect(DEMO_TAKE.t).toHaveLength(93);
    expect(DEMO_TAKE.b[0]).toBe(1.407);
    expect(DEMO_TAKE.b[92]).toBe(31.9388);

    const summary = summarizeTake(DEMO_TAKE);
    expect(summary.hitCount).toBe(93);
    expect(summary.medianBpm).toBe(100);
    expect(summary.medianMs).not.toBeNull();
    expect(summary.iqrMs).not.toBeNull();

    const kv = createMemoryKv();
    const settings = new LocalStorageSettingsStore(kv);
    const repo = new InMemorySessionStore();

    // Seed alongside a newer take — demo take must sort last (oldest).
    await repo.saveTake(makeTake({ id: 'user-take', createdAt: '2026-12-28T18:00:00.000Z' }));
    const seededFirst = await ensureDemoTakeSeeded(repo, settings);
    expect(seededFirst).toBe(true);
    expect(kv.getItem(DEMO_TAKE_SEEDED_STORAGE_KEY)).toBe('1');

    const listed = await repo.listTakes();
    expect(listed.map((t) => t.id)).toEqual(['user-take', DEMO_TAKE_ID]);

    // Deleting the demo take must keep it deleted across subsequent launches.
    await repo.deleteTake(DEMO_TAKE_ID);
    const seededSecond = await ensureDemoTakeSeeded(repo, settings);
    expect(seededSecond).toBe(false);
    expect((await repo.listTakes()).map((t) => t.id)).toEqual(['user-take']);

    // Already-present DEMO_TAKE must not be overwritten.
    const customRepo = new InMemorySessionStore();
    const customSettings = new LocalStorageSettingsStore(createMemoryKv());
    const customDemo = { ...DEMO_TAKE, title: 'Custom Demo Title' };
    await customRepo.saveTake(customDemo);
    const seededThird = await ensureDemoTakeSeeded(customRepo, customSettings);
    expect(seededThird).toBe(false);
    expect((await customRepo.getTake(DEMO_TAKE_ID))?.title).toBe('Custom Demo Title');
  });

  it('validates, persists, and clears optional beatOffset via updateTakeMeta', async () => {
    expect(validateStoredTake(makeTake({ beatOffset: 4 })).ok).toBe(true);
    expect(validateStoredTake(makeTake({ beatOffset: -2 })).ok).toBe(true);
    expect(validateStoredTake(makeTake({ beatOffset: 0 })).ok).toBe(true);
    expect(validateStoredTake(makeTake({ beatOffset: 1.5 })).ok).toBe(false);

    const validatedZero = validateStoredTake(makeTake({ beatOffset: 0 }));
    expect(validatedZero.ok).toBe(true);
    if (validatedZero.ok) {
      expect(validatedZero.value.beatOffset).toBeUndefined();
    }

    const repo = new InMemorySessionStore();
    await repo.saveTake(makeTake({ id: 'align-take' }));
    const updated = await repo.updateTakeMeta('align-take', { beatOffset: 3 });
    expect(updated?.beatOffset).toBe(3);
    expect((await repo.getTake('align-take'))?.beatOffset).toBe(3);

    const cleared = await repo.updateTakeMeta('align-take', { beatOffset: 0 });
    expect(cleared?.beatOffset).toBeUndefined();
    expect((await repo.getTake('align-take'))?.beatOffset).toBeUndefined();
  });

  it('persists valid clickChannelMappings and keeps legacy clock prefs compatible', () => {
    const kv = createMemoryKv();
    const store = new LocalStorageSettingsStore(kv);

    // Legacy prefs without clickChannelMappings load cleanly with no extra key.
    kv.setItem(CLOCK_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, bpm: 108 }));
    const legacy = store.loadClockPreferences();
    expect(legacy.bpm).toBe(108);
    expect(legacy.clickChannelMappings).toBeUndefined();

    // Valid stereo/mono entries persist; invalid entries are dropped.
    kv.setItem(
      CLOCK_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        bpm: 120,
        clickChannelMappings: {
          'scarlett-16i16': { mode: 'stereo', left: 2, right: 3 },
          'mono-dev': { mode: 'mono', channel: 4 },
          bad: { mode: 'stereo', left: -1, right: 2 },
        },
      }),
    );
    const loaded = store.loadClockPreferences();
    expect(loaded.clickChannelMappings).toEqual({
      'scarlett-16i16': { mode: 'stereo', left: 2, right: 3 },
      'mono-dev': { mode: 'mono', channel: 4 },
    });
  });
});

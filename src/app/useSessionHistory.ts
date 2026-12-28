import { useCallback, useEffect, useRef, useState } from 'react';
import {
  InMemorySessionStore,
  IndexedDbSessionStore,
  defaultSettingsStore,
  ensureDemoTakeSeeded,
  exportTakeToJson,
  exportTakesBundleToJson,
  importTakesFromJson,
  type StorageRepository,
  type StoredTake,
  type TakeSummary,
  type UpdateTakeMetaPatch,
} from '../core/storage';

export type SessionStorageMode = 'indexeddb' | 'memory';

export type ImportTakesResult =
  | { readonly ok: true; readonly importedCount: number; readonly firstTakeId: string | null }
  | { readonly ok: false; readonly error: string };

export interface SessionHistoryState {
  readonly takes: readonly TakeSummary[];
  readonly isLoading: boolean;
  readonly storageMode: SessionStorageMode;
  readonly storageError: string | null;
  readonly selectedTakeId: string | null;
  readonly selectedTake: StoredTake | null;
  readonly lastSavedTakeId: string | null;
  readonly saveTake: (take: StoredTake) => Promise<void>;
  readonly getTake: (id: string) => Promise<StoredTake | null>;
  readonly selectTake: (id: string | null) => Promise<StoredTake | null>;
  readonly updateTakeMeta: (id: string, patch: UpdateTakeMetaPatch) => Promise<StoredTake | null>;
  readonly deleteTake: (id: string) => Promise<string | null>;
  readonly exportTakeJson: (id: string) => Promise<string | null>;
  readonly exportAllTakesJson: () => Promise<string>;
  readonly importTakesJson: (jsonText: string) => Promise<ImportTakesResult>;
}

export function useSessionHistory(): SessionHistoryState {
  const idbRef = useRef<IndexedDbSessionStore | null>(null);
  const memoryRef = useRef<InMemorySessionStore>(new InMemorySessionStore());
  const repoRef = useRef<StorageRepository | null>(null);

  if (!repoRef.current) {
    if (typeof globalThis.indexedDB !== 'undefined') {
      const idb = new IndexedDbSessionStore();
      idbRef.current = idb;
      repoRef.current = idb;
    } else {
      repoRef.current = memoryRef.current;
    }
  }

  const [takes, setTakes] = useState<readonly TakeSummary[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [storageMode, setStorageMode] = useState<SessionStorageMode>(
    typeof globalThis.indexedDB !== 'undefined' ? 'indexeddb' : 'memory',
  );
  const [storageError, setStorageError] = useState<string | null>(
    typeof globalThis.indexedDB !== 'undefined'
      ? null
      : 'IndexedDB is unavailable; takes are kept in memory for this tab only.',
  );
  const [selectedTakeId, setSelectedTakeId] = useState<string | null>(null);
  const [selectedTake, setSelectedTake] = useState<StoredTake | null>(null);
  const [lastSavedTakeId, setLastSavedTakeId] = useState<string | null>(null);

  const selectedTakeIdRef = useRef(selectedTakeId);
  selectedTakeIdRef.current = selectedTakeId;

  const fallbackToMemory = useCallback((err: unknown): StorageRepository => {
    const message = err instanceof Error ? err.message : String(err);
    repoRef.current = memoryRef.current;
    setStorageMode('memory');
    setStorageError(`Local IndexedDB failed (${message}); using temporary in-memory storage.`);
    return memoryRef.current;
  }, []);

  const withRepo = useCallback(
    async <T>(op: (repo: StorageRepository) => Promise<T>): Promise<T> => {
      const active = repoRef.current ?? memoryRef.current;
      try {
        return await op(active);
      } catch (err) {
        if (active !== memoryRef.current) {
          const fallback = fallbackToMemory(err);
          return op(fallback);
        }
        throw err;
      }
    },
    [fallbackToMemory],
  );

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    void withRepo(async (repo) => {
      await ensureDemoTakeSeeded(repo, defaultSettingsStore);
      return repo.listTakes();
    })
      .then((list) => {
        if (!cancelled) {
          setTakes(list);
          setIsLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setStorageError(err instanceof Error ? err.message : String(err));
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
      idbRef.current?.close();
    };
  }, [withRepo]);

  const refreshList = useCallback(async (): Promise<TakeSummary[]> => {
    const next = await withRepo((repo) => repo.listTakes());
    setTakes(next);
    return next;
  }, [withRepo]);

  const saveTake = useCallback(
    async (take: StoredTake) => {
      await withRepo((repo) => repo.saveTake(take));
      setLastSavedTakeId(take.id);
      if (selectedTakeIdRef.current === take.id) {
        setSelectedTake(take);
      }
      await refreshList();
    },
    [refreshList, withRepo],
  );

  const getTake = useCallback(
    async (id: string): Promise<StoredTake | null> => {
      return withRepo((repo) => repo.getTake(id));
    },
    [withRepo],
  );

  const selectTake = useCallback(
    async (id: string | null): Promise<StoredTake | null> => {
      selectedTakeIdRef.current = id;
      setSelectedTakeId(id);
      if (!id) {
        setSelectedTake(null);
        return null;
      }
      const loaded = await withRepo((repo) => repo.getTake(id));
      if (selectedTakeIdRef.current === id) {
        setSelectedTake(loaded);
      }
      return loaded;
    },
    [withRepo],
  );

  const updateTakeMeta = useCallback(
    async (id: string, patch: UpdateTakeMetaPatch): Promise<StoredTake | null> => {
      const updated = await withRepo((repo) => repo.updateTakeMeta(id, patch));
      if (updated && selectedTakeIdRef.current === id) {
        setSelectedTake(updated);
      }
      await refreshList();
      return updated;
    },
    [refreshList, withRepo],
  );

  const deleteTake = useCallback(
    async (id: string): Promise<string | null> => {
      await withRepo((repo) => repo.deleteTake(id));
      const nextList = await refreshList();
      const nextId = nextList[0]?.id ?? null;
      if (selectedTakeIdRef.current === id) {
        selectedTakeIdRef.current = nextId;
        setSelectedTakeId(nextId);
        if (nextId) {
          const nextTake = await withRepo((repo) => repo.getTake(nextId));
          if (selectedTakeIdRef.current === nextId) {
            setSelectedTake(nextTake);
          }
        } else {
          setSelectedTake(null);
        }
      }
      setLastSavedTakeId((prev) => (prev === id ? null : prev));
      return nextId;
    },
    [refreshList, withRepo],
  );

  const exportTakeJson = useCallback(
    async (id: string): Promise<string | null> => {
      const take = await withRepo((repo) => repo.getTake(id));
      return take ? exportTakeToJson(take) : null;
    },
    [withRepo],
  );

  const exportAllTakesJson = useCallback(async (): Promise<string> => {
    const all = await withRepo((repo) => repo.getAllTakes());
    return exportTakesBundleToJson(all);
  }, [withRepo]);

  const importTakesJson = useCallback(
    async (jsonText: string): Promise<ImportTakesResult> => {
      const parsed = importTakesFromJson(jsonText);
      if (!parsed.ok) {
        return parsed;
      }
      for (const take of parsed.value) {
        await withRepo((repo) => repo.saveTake(take));
      }
      await refreshList();
      const firstTake = parsed.value[0] ?? null;
      if (firstTake) {
        setSelectedTakeId(firstTake.id);
        setSelectedTake(firstTake);
      }
      return {
        ok: true,
        importedCount: parsed.value.length,
        firstTakeId: firstTake?.id ?? null,
      };
    },
    [refreshList, withRepo],
  );

  return {
    takes,
    isLoading,
    storageMode,
    storageError,
    selectedTakeId,
    selectedTake,
    lastSavedTakeId,
    saveTake,
    getTake,
    selectTake,
    updateTakeMeta,
    deleteTake,
    exportTakeJson,
    exportAllTakesJson,
    importTakesJson,
  };
}

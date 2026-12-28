import { summarizeTake, validateStoredTake } from './schema';
import type { StorageRepository, StoredTake, TakeSummary, UpdateTakeMetaPatch } from './types';

export const DEFAULT_IDB_NAME = 'drums-timing-coach';
export const DEFAULT_IDB_VERSION = 1;
export const TAKES_STORE_NAME = 'takes';
export const CREATED_AT_INDEX_NAME = 'by_createdAt';

export interface IndexedDbSessionStoreOptions {
  readonly dbName?: string;
  readonly idbFactory?: IDBFactory;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

function sortNewestFirst<T extends { readonly createdAt: string }>(items: T[]): T[] {
  return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export class IndexedDbSessionStore implements StorageRepository {
  private readonly dbName: string;
  private readonly idbFactory: IDBFactory | undefined;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private dbInstance: IDBDatabase | null = null;

  constructor(options?: IndexedDbSessionStoreOptions) {
    this.dbName = options?.dbName ?? DEFAULT_IDB_NAME;
    this.idbFactory = options?.idbFactory ?? globalThis.indexedDB;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }
    const factory = this.idbFactory;
    if (!factory) {
      return Promise.reject(new Error('IndexedDB is not available in this browser environment.'));
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(this.dbName, DEFAULT_IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(TAKES_STORE_NAME)) {
          const store = db.createObjectStore(TAKES_STORE_NAME, { keyPath: 'id' });
          store.createIndex(CREATED_AT_INDEX_NAME, 'createdAt', { unique: false });
        }
      };
      request.onsuccess = () => {
        this.dbInstance = request.result;
        resolve(request.result);
      };
      request.onerror = () => {
        this.dbPromise = null;
        reject(request.error ?? new Error('Failed to open IndexedDB database.'));
      };
    });

    return this.dbPromise;
  }

  async saveTake(take: StoredTake): Promise<void> {
    const validated = validateStoredTake(take);
    if (!validated.ok) {
      throw new Error(`Refusing to save invalid take: ${validated.error}`);
    }
    const db = await this.openDb();
    const tx = db.transaction(TAKES_STORE_NAME, 'readwrite');
    const store = tx.objectStore(TAKES_STORE_NAME);
    store.put(validated.value);
    await transactionDone(tx);
  }

  async getTake(id: string): Promise<StoredTake | null> {
    const db = await this.openDb();
    const tx = db.transaction(TAKES_STORE_NAME, 'readonly');
    const store = tx.objectStore(TAKES_STORE_NAME);
    const raw: unknown = await requestToPromise(store.get(id));
    await transactionDone(tx);
    if (raw === undefined || raw === null) {
      return null;
    }
    const validated = validateStoredTake(raw);
    return validated.ok ? validated.value : null;
  }

  async getAllTakes(): Promise<StoredTake[]> {
    const db = await this.openDb();
    const tx = db.transaction(TAKES_STORE_NAME, 'readonly');
    const store = tx.objectStore(TAKES_STORE_NAME);
    const rawList: unknown[] = await requestToPromise(store.getAll());
    await transactionDone(tx);
    const takes: StoredTake[] = [];
    for (const raw of rawList) {
      const validated = validateStoredTake(raw);
      if (validated.ok) {
        takes.push(validated.value);
      }
    }
    return sortNewestFirst(takes);
  }

  async listTakes(): Promise<TakeSummary[]> {
    const takes = await this.getAllTakes();
    return takes.map(summarizeTake);
  }

  async updateTakeMeta(id: string, patch: UpdateTakeMetaPatch): Promise<StoredTake | null> {
    const existing = await this.getTake(id);
    if (!existing) {
      return null;
    }
    const nextBeatOffset = patch.beatOffset !== undefined ? patch.beatOffset : existing.beatOffset;
    const { beatOffset: _ignoredBeatOffset, ...base } = existing;
    void _ignoredBeatOffset;
    const updated: StoredTake = {
      ...base,
      title: patch.title !== undefined ? patch.title : existing.title,
      subdivisionOverride:
        patch.subdivisionOverride !== undefined
          ? patch.subdivisionOverride
          : existing.subdivisionOverride,
      ...(nextBeatOffset !== undefined && nextBeatOffset !== 0
        ? { beatOffset: nextBeatOffset }
        : {}),
    };
    const validated = validateStoredTake(updated);
    if (!validated.ok) {
      throw new Error(`Invalid take metadata update: ${validated.error}`);
    }
    await this.saveTake(validated.value);
    return validated.value;
  }

  async deleteTake(id: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(TAKES_STORE_NAME, 'readwrite');
    const store = tx.objectStore(TAKES_STORE_NAME);
    store.delete(id);
    await transactionDone(tx);
  }

  async clearAllTakes(): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(TAKES_STORE_NAME, 'readwrite');
    const store = tx.objectStore(TAKES_STORE_NAME);
    store.clear();
    await transactionDone(tx);
  }

  close(): void {
    if (this.dbInstance) {
      this.dbInstance.close();
      this.dbInstance = null;
    }
    this.dbPromise = null;
  }
}

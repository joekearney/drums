import { summarizeTake, validateStoredTake } from './schema';
import type { StorageRepository, StoredTake, TakeSummary, UpdateTakeMetaPatch } from './types';

function sortNewestFirst<T extends { readonly createdAt: string }>(items: T[]): T[] {
  return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export class InMemorySessionStore implements StorageRepository {
  private readonly takes = new Map<string, StoredTake>();

  async saveTake(take: StoredTake): Promise<void> {
    const validated = validateStoredTake(take);
    if (!validated.ok) {
      throw new Error(`Refusing to save invalid take: ${validated.error}`);
    }
    this.takes.set(validated.value.id, validated.value);
  }

  async getTake(id: string): Promise<StoredTake | null> {
    return this.takes.get(id) ?? null;
  }

  async getAllTakes(): Promise<StoredTake[]> {
    return sortNewestFirst(Array.from(this.takes.values()));
  }

  async listTakes(): Promise<TakeSummary[]> {
    const all = await this.getAllTakes();
    return all.map(summarizeTake);
  }

  async updateTakeMeta(id: string, patch: UpdateTakeMetaPatch): Promise<StoredTake | null> {
    const existing = this.takes.get(id);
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
    this.takes.set(id, validated.value);
    return validated.value;
  }

  async deleteTake(id: string): Promise<void> {
    this.takes.delete(id);
  }

  async clearAllTakes(): Promise<void> {
    this.takes.clear();
  }
}

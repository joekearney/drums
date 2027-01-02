import { validateBeatMapV1, type BeatMapV1 } from '../core/clock';
import type { TauriIpcClient } from './tauriIpc';
import type {
  ExtractionJobEvent,
  LocalStemPaths,
  ResolveBeatMapRequest,
  TrackLibraryService,
  TrackManifest,
  TrackSummary,
} from './types';

export const TRACK_EXTRACTION_JOB_EVENT = 'track-extraction-job';

export class TauriLocalTrackLibrary implements TrackLibraryService {
  readonly supportsLocalExtraction = true;

  private readonly ipc: TauriIpcClient;

  constructor(ipc: TauriIpcClient) {
    this.ipc = ipc;
  }

  async listTracks(): Promise<readonly TrackSummary[]> {
    const rows = await this.ipc.invoke<readonly TrackSummary[]>('library_list_tracks');
    return Array.isArray(rows) ? rows : [];
  }

  async getTrack(trackId: string): Promise<TrackManifest | null> {
    const manifest = await this.ipc.invoke<TrackManifest | null>('library_get_track', { trackId });
    return manifest ?? null;
  }

  async pickAndImportLocalFile(): Promise<TrackManifest | null> {
    const selectedPath = await this.ipc.invoke<string | null>('library_pick_local_file');
    if (!selectedPath) {
      return null;
    }
    return this.importLocalFilePath(selectedPath);
  }

  async importLocalFilePath(sourcePath: string): Promise<TrackManifest> {
    return this.ipc.invoke<TrackManifest>('library_import_local_file', { sourcePath });
  }

  async getBeatMap(trackId: string, rev?: number | 'latest'): Promise<BeatMapV1 | null> {
    const numericRev = typeof rev === 'number' && Number.isInteger(rev) ? rev : null;
    const raw = await this.ipc.invoke<unknown>('library_get_beatmap', {
      trackId,
      rev: numericRev,
    });
    if (raw === null || raw === undefined) {
      return null;
    }
    const validation = validateBeatMapV1(raw);
    return validation.ok ? validation.value : null;
  }

  async saveBeatMap(beatMap: BeatMapV1): Promise<BeatMapV1> {
    const saved = await this.ipc.invoke<unknown>('library_save_beatmap', { beatMap });
    const validation = validateBeatMapV1(saved);
    if (!validation.ok) {
      throw new Error(`Saved BeatMap failed validation: ${validation.error}`);
    }
    return validation.value;
  }

  async resolveBeatMap(req: ResolveBeatMapRequest): Promise<BeatMapV1> {
    const resolved = await this.ipc.invoke<unknown>('library_resolve_beatmap', {
      trackId: req.trackId,
      request: req,
    });
    const validation = validateBeatMapV1(resolved);
    if (!validation.ok) {
      throw new Error(`Resolved BeatMap failed validation: ${validation.error}`);
    }
    return validation.value;
  }

  async startStemSeparation(trackId: string, tier: 'quality' | 'preview'): Promise<string> {
    return this.ipc.invoke<string>('library_start_separation', { trackId, tier });
  }

  subscribeJobs(listener: (job: ExtractionJobEvent) => void): () => void {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void this.ipc
      .listen<ExtractionJobEvent>(TRACK_EXTRACTION_JOB_EVENT, (payload) => {
        if (!cancelled) {
          listener(payload);
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }

  async exportV51Wav(
    trackId: string,
    opts: { readonly accentDownbeat: boolean; readonly outDir?: string },
  ): Promise<string[]> {
    const files = await this.ipc.invoke<readonly string[]>('library_export_v51_wav', {
      trackId,
      accentDownbeat: opts.accentDownbeat,
      outDir: opts.outDir ?? null,
    });
    return Array.isArray(files) ? [...files] : [];
  }

  async getLocalStemPaths(trackId: string): Promise<LocalStemPaths> {
    const res = await this.ipc.invoke<LocalStemPaths>('library_get_local_stem_paths', {
      trackId,
    });
    return {
      sourcePath: res?.sourcePath ?? null,
      noDrumsPath: res?.noDrumsPath ?? null,
      drumsPath: res?.drumsPath ?? null,
    };
  }

  async readPeaks(trackId: string): Promise<Int8Array | null> {
    const bytes = await this.ipc.invoke<number[] | Uint8Array | null>('library_read_peaks', {
      trackId,
    });
    if (!bytes) {
      return null;
    }
    const u8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    return new Int8Array(u8.buffer, u8.byteOffset, u8.byteLength);
  }

  async clearCachedSource(trackId: string): Promise<void> {
    await this.ipc.invoke('library_clear_cached_source', { trackId });
  }

  async revealSourceInFinder(trackId: string): Promise<void> {
    await this.ipc.invoke('library_reveal_source_in_finder', { trackId });
  }
}

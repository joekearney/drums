import type { BeatMapV1 } from '../core/clock';
import type {
  ExtractionJobEvent,
  LocalStemPaths,
  ResolveBeatMapRequest,
  TrackLibraryService,
  TrackManifest,
  TrackSummary,
} from './types';

const DESKTOP_ONLY_ERROR =
  'Local audio extraction and stem separation require the macOS desktop app.';

/**
 * Lightweight browser fallback for Phase A (local macOS only).
 * Phase B will provide a network-backed `DrumsHubTrackLibrary` implementing the same interface.
 */
export class WebLocalTrackLibrary implements TrackLibraryService {
  readonly supportsLocalExtraction = false;

  private readonly manifests = new Map<string, TrackManifest>();
  private readonly beatMaps = new Map<string, BeatMapV1[]>();

  async listTracks(): Promise<readonly TrackSummary[]> {
    const list: TrackSummary[] = [];
    for (const manifest of this.manifests.values()) {
      const revisions = this.beatMaps.get(manifest.trackId) ?? [];
      const latest = revisions[revisions.length - 1] ?? null;
      list.push({
        trackId: manifest.trackId,
        title: manifest.title,
        artist: manifest.artist,
        album: manifest.album,
        durationSec: manifest.durationSec,
        activeBeatMapRevision: manifest.activeBeatMapRevision,
        activeBeatMapStatus: manifest.activeBeatMapStatus,
        medianBpm: latest?.gridInfo.medianBpm ?? null,
        bpmMin:
          latest && latest.localBpmCurve1Hz.length > 0
            ? Math.min(...latest.localBpmCurve1Hz)
            : (latest?.gridInfo.medianBpm ?? null),
        bpmMax:
          latest && latest.localBpmCurve1Hz.length > 0
            ? Math.max(...latest.localBpmCurve1Hz)
            : (latest?.gridInfo.medianBpm ?? null),
        chosenMode: latest?.gridInfo.chosenMode ?? null,
        flagCount:
          latest?.flaggedRegions.filter((f) => (f.reviewStatus ?? 'open') === 'open').length ?? 0,
        hasNoDrumsStem: false,
        hasDrumsStem: false,
        hasSourceAudio: false,
        stemTier: manifest.stems?.tier ?? null,
        stemSeparator: manifest.stems?.separator ?? null,
        activeContentHash: manifest.activeContentHash,
        updatedAt: manifest.updatedAt,
      });
    }
    return list;
  }

  async getTrack(trackId: string): Promise<TrackManifest | null> {
    return this.manifests.get(trackId) ?? null;
  }

  async pickAndImportLocalFile(): Promise<TrackManifest | null> {
    return null;
  }

  async getBeatMap(trackId: string, rev?: number | 'latest'): Promise<BeatMapV1 | null> {
    const revisions = this.beatMaps.get(trackId);
    if (!revisions || revisions.length === 0) {
      return null;
    }
    if (rev === undefined || rev === 'latest') {
      return revisions[revisions.length - 1] ?? null;
    }
    return revisions.find((bm) => bm.revision === rev) ?? null;
  }

  async saveBeatMap(beatMap: BeatMapV1): Promise<BeatMapV1> {
    const existing = this.beatMaps.get(beatMap.trackId) ?? [];
    const prevRev = existing[existing.length - 1]?.revision ?? 0;
    const nextRev = prevRev + 1;
    const saved: BeatMapV1 = {
      ...beatMap,
      revision: nextRev,
      ...(prevRev > 0 && beatMap.baseRevision === undefined ? { baseRevision: prevRev } : {}),
    };
    this.beatMaps.set(beatMap.trackId, [...existing, saved]);

    const prevManifest = this.manifests.get(beatMap.trackId);
    if (prevManifest) {
      this.manifests.set(beatMap.trackId, {
        ...prevManifest,
        activeBeatMapRevision: nextRev,
        activeBeatMapStatus: saved.status,
        updatedAt: new Date().toISOString(),
      });
    }
    return saved;
  }

  async resolveBeatMap(_req: ResolveBeatMapRequest): Promise<BeatMapV1> {
    void _req;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async startStemSeparation(_trackId: string, _tier: 'quality' | 'preview'): Promise<string> {
    void _trackId;
    void _tier;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  subscribeJobs(_listener: (job: ExtractionJobEvent) => void): () => void {
    void _listener;
    return () => {};
  }

  async exportV51Wav(
    _trackId: string,
    _opts: { readonly accentDownbeat: boolean; readonly outDir?: string },
  ): Promise<string[]> {
    void _trackId;
    void _opts;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async getLocalStemPaths(_trackId: string): Promise<LocalStemPaths> {
    void _trackId;
    return { sourcePath: null, noDrumsPath: null, drumsPath: null };
  }

  async readPeaks(_trackId: string): Promise<Int8Array | null> {
    void _trackId;
    return null;
  }
}

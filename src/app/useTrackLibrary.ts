import { useCallback, useEffect, useState } from 'react';
import type { BeatMapV1 } from '../core/clock';
import {
  usePlatform,
  type ExtractionJobEvent,
  type LocalStemPaths,
  type ResolveBeatMapRequest,
  type TrackManifest,
  type TrackSummary,
} from '../platform';
import {
  filterTracks,
  formatTrackBpm,
  formatTrackBpmTooltip,
  formatTrackDuration,
  formatTrackStemLabel,
  formatTrackStemTooltip,
  type TrackLibraryViewMode,
} from './trackLibraryHelpers';

export {
  filterTracks,
  formatTrackBpm,
  formatTrackBpmTooltip,
  formatTrackDuration,
  formatTrackStemLabel,
  formatTrackStemTooltip,
};
export type {
  ExtractionJobEvent,
  LocalStemPaths,
  ResolveBeatMapRequest,
  TrackLibraryViewMode,
  TrackManifest,
  TrackSummary,
};

export interface V51ExportResult {
  readonly trackId: string;
  readonly files: readonly string[];
}

export interface TrackLibraryControllerState {
  readonly supportsLocalExtraction: boolean;
  readonly tracks: readonly TrackSummary[];
  readonly jobsByTrackId: Readonly<Record<string, ExtractionJobEvent>>;
  readonly isLoading: boolean;
  readonly isImporting: boolean;
  readonly busyTrackIds: ReadonlySet<string>;
  readonly viewMode: TrackLibraryViewMode;
  readonly setViewMode: (mode: TrackLibraryViewMode) => void;
  readonly filterQuery: string;
  readonly setFilterQuery: (query: string) => void;
  readonly error: string | null;
  readonly exportResult: V51ExportResult | null;
  readonly clearError: () => void;
  readonly clearExportResult: () => void;
  readonly refresh: () => Promise<void>;
  readonly pickAndImportLocalFile: () => Promise<TrackManifest | null>;
  readonly importLocalFilePath: (sourcePath: string) => Promise<TrackManifest | null>;
  readonly getTrack: (trackId: string) => Promise<TrackManifest | null>;
  readonly getBeatMap: (trackId: string, rev?: number | 'latest') => Promise<BeatMapV1 | null>;
  readonly saveBeatMap: (beatMap: BeatMapV1) => Promise<BeatMapV1>;
  readonly resolveBeatMap: (req: ResolveBeatMapRequest) => Promise<BeatMapV1>;
  readonly startStemSeparation: (
    trackId: string,
    tier?: 'quality' | 'preview',
  ) => Promise<string | null>;
  readonly exportV51Wav: (
    trackId: string,
    opts?: { readonly accentDownbeat?: boolean; readonly outDir?: string },
  ) => Promise<string[]>;
  readonly getLocalStemPaths: (trackId: string) => Promise<LocalStemPaths>;
  readonly readPeaks: (trackId: string) => Promise<Int8Array | null>;
  readonly clearCachedSource: (trackId: string) => Promise<void>;
  readonly revealSourceInFinder: (trackId: string) => Promise<void>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useTrackLibrary(): TrackLibraryControllerState {
  const { trackLibrary } = usePlatform();

  const [tracks, setTracks] = useState<readonly TrackSummary[]>([]);
  const [jobsByTrackId, setJobsByTrackId] = useState<Record<string, ExtractionJobEvent>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isImporting, setIsImporting] = useState(false);
  const [busyTrackIds, setBusyTrackIds] = useState<ReadonlySet<string>>(() => new Set());
  const [viewMode, setViewMode] = useState<TrackLibraryViewMode>('cards');
  const [filterQuery, setFilterQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<V51ExportResult | null>(null);

  const setTrackBusy = useCallback((trackId: string, busy: boolean) => {
    setBusyTrackIds((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(trackId);
      } else {
        next.delete(trackId);
      }
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await trackLibrary.listTracks();
      setTracks(list);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setIsLoading(false);
    }
  }, [trackLibrary]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return trackLibrary.subscribeJobs((job) => {
      setJobsByTrackId((prev) => ({
        ...prev,
        [job.trackId]: job,
      }));
      if (job.status === 'error' && job.error) {
        setError(job.error);
      }
      if (job.status === 'complete' || job.status === 'error') {
        void refresh();
      }
    });
  }, [refresh, trackLibrary]);

  const pickAndImportLocalFile = useCallback(async (): Promise<TrackManifest | null> => {
    setError(null);
    setIsImporting(true);
    try {
      const manifest = await trackLibrary.pickAndImportLocalFile();
      if (manifest) {
        await refresh();
      }
      return manifest;
    } catch (err) {
      setError(errorMessage(err));
      return null;
    } finally {
      setIsImporting(false);
    }
  }, [refresh, trackLibrary]);

  const importLocalFilePath = useCallback(
    async (sourcePath: string): Promise<TrackManifest | null> => {
      if (!trackLibrary.importLocalFilePath) {
        setError('Importing a local file path requires the macOS desktop app.');
        return null;
      }
      setError(null);
      setIsImporting(true);
      try {
        const manifest = await trackLibrary.importLocalFilePath(sourcePath);
        await refresh();
        return manifest;
      } catch (err) {
        setError(errorMessage(err));
        return null;
      } finally {
        setIsImporting(false);
      }
    },
    [refresh, trackLibrary],
  );

  const getTrack = useCallback((trackId: string) => trackLibrary.getTrack(trackId), [trackLibrary]);

  const getBeatMap = useCallback(
    (trackId: string, rev?: number | 'latest') => trackLibrary.getBeatMap(trackId, rev),
    [trackLibrary],
  );

  const saveBeatMap = useCallback(
    async (beatMap: BeatMapV1): Promise<BeatMapV1> => {
      const saved = await trackLibrary.saveBeatMap(beatMap);
      await refresh();
      return saved;
    },
    [refresh, trackLibrary],
  );

  const resolveBeatMap = useCallback(
    (req: ResolveBeatMapRequest) => trackLibrary.resolveBeatMap(req),
    [trackLibrary],
  );

  const startStemSeparation = useCallback(
    async (trackId: string, tier: 'quality' | 'preview' = 'preview'): Promise<string | null> => {
      setError(null);
      setTrackBusy(trackId, true);
      try {
        const jobId = await trackLibrary.startStemSeparation(trackId, tier);
        return jobId;
      } catch (err) {
        setError(errorMessage(err));
        return null;
      } finally {
        setTrackBusy(trackId, false);
      }
    },
    [setTrackBusy, trackLibrary],
  );

  const exportV51Wav = useCallback(
    async (
      trackId: string,
      opts?: { readonly accentDownbeat?: boolean; readonly outDir?: string },
    ): Promise<string[]> => {
      setError(null);
      setExportResult(null);
      setTrackBusy(trackId, true);
      try {
        const files = await trackLibrary.exportV51Wav(trackId, {
          accentDownbeat: opts?.accentDownbeat ?? false,
          ...(opts?.outDir !== undefined ? { outDir: opts.outDir } : {}),
        });
        setExportResult({ trackId, files });
        return files;
      } catch (err) {
        setError(errorMessage(err));
        return [];
      } finally {
        setTrackBusy(trackId, false);
      }
    },
    [setTrackBusy, trackLibrary],
  );

  const getLocalStemPaths = useCallback(
    (trackId: string) => trackLibrary.getLocalStemPaths(trackId),
    [trackLibrary],
  );

  const readPeaks = useCallback(
    (trackId: string) => trackLibrary.readPeaks(trackId),
    [trackLibrary],
  );

  const clearCachedSource = useCallback(
    async (trackId: string): Promise<void> => {
      if (!trackLibrary.clearCachedSource) {
        return;
      }
      setError(null);
      setTrackBusy(trackId, true);
      try {
        await trackLibrary.clearCachedSource(trackId);
        await refresh();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setTrackBusy(trackId, false);
      }
    },
    [refresh, setTrackBusy, trackLibrary],
  );

  const revealSourceInFinder = useCallback(
    async (trackId: string): Promise<void> => {
      if (!trackLibrary.revealSourceInFinder) {
        return;
      }
      setError(null);
      try {
        await trackLibrary.revealSourceInFinder(trackId);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [trackLibrary],
  );

  return {
    supportsLocalExtraction: trackLibrary.supportsLocalExtraction,
    tracks,
    jobsByTrackId,
    isLoading,
    isImporting,
    busyTrackIds,
    viewMode,
    setViewMode,
    filterQuery,
    setFilterQuery,
    error,
    exportResult,
    clearError: useCallback(() => setError(null), []),
    clearExportResult: useCallback(() => setExportResult(null), []),
    refresh,
    pickAndImportLocalFile,
    importLocalFilePath,
    getTrack,
    getBeatMap,
    saveBeatMap,
    resolveBeatMap,
    startStemSeparation,
    exportV51Wav,
    getLocalStemPaths,
    readPeaks,
    clearCachedSource,
    revealSourceInFinder,
  };
}

import { useEffect, useState } from 'react';
import type { BeatMapV1 } from '../../core/clock';
import type {
  ExtractionJobEvent,
  TrackLibraryControllerState,
  TrackManifest,
  TrackSummary,
} from '../../app/useTrackLibrary';
import styles from './TrackLibraryView.module.css';

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBpmSummary(track: TrackSummary): string | null {
  if (track.medianBpm === null) return null;
  const min = track.bpmMin ?? track.medianBpm;
  const max = track.bpmMax ?? track.medianBpm;
  const modeSuffix = track.chosenMode === 'constant-grid' ? 'grid' : 'adaptive';
  if (Math.round(max) - Math.round(min) >= 2) {
    return `${Math.round(min)}–${Math.round(max)} BPM (${modeSuffix})`;
  }
  return `${track.medianBpm.toFixed(1)} BPM (${modeSuffix})`;
}

function stageLabel(job: ExtractionJobEvent): string {
  switch (job.stage) {
    case 'extract-beatmap':
      return 'Extracting BeatMap';
    case 'separate-stems':
      return 'Preparing Drumless';
    case 'export-v51-wav':
      return 'Exporting V51 WAV';
  }
}

function stemTierLabel(track: TrackSummary): string {
  if (track.stemTier === 'quality' || track.stemSeparator === 'bs-roformer-sw') {
    return 'High Quality · BS-Roformer';
  }
  if (track.stemSeparator === 'htdemucs-pytorch') {
    return 'Demucs (PyTorch)';
  }
  if (track.stemTier === 'preview' || track.stemSeparator === 'demucs-mlx-htdemucs') {
    return 'Demucs MLX';
  }
  return track.hasDrumsStem ? 'No Drums + Drums' : 'No Drums';
}

export interface TrackLibraryViewProps {
  readonly library: TrackLibraryControllerState;
  readonly onBackToLive: () => void;
  readonly onPracticeTrack: (trackId: string) => void;
  readonly onVerifyClick: (trackId: string) => void;
}

export function TrackLibraryView({
  library,
  onBackToLive,
  onPracticeTrack,
  onVerifyClick,
}: TrackLibraryViewProps) {
  const {
    supportsLocalExtraction,
    tracks,
    jobsByTrackId,
    isLoading,
    isImporting,
    busyTrackIds,
    error,
    exportResult,
  } = library;

  return (
    <section className={styles.view} aria-label="Track Library">
      <div className={styles.headerBar}>
        <div className={styles.headerLeft}>
          <button type="button" onClick={onBackToLive} className={styles.btn}>
            ← Live practice
          </button>
          <div>
            <h1 className={styles.title}>Track Library</h1>
            <p className={styles.subtitle}>
              Local drumless stems &amp; variable-tempo beat maps (Phase A, macOS)
            </p>
          </div>
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            onClick={() => void library.refresh()}
            className={styles.btn}
            disabled={isLoading}
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void library.pickAndImportLocalFile()}
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={!supportsLocalExtraction || isImporting}
            title={
              supportsLocalExtraction
                ? 'Choose a local audio file (.flac, .m4a, .wav, .mp3) to extract beat map and drumless stems'
                : 'Local audio extraction requires the macOS desktop app'
            }
          >
            {isImporting ? 'Extracting BeatMap…' : 'Import Local Audio…'}
          </button>
        </div>
      </div>

      {!supportsLocalExtraction && (
        <div className={`${styles.banner} ${styles.bannerInfo}`}>
          <span>
            Local extraction and stem separation run in the macOS desktop app. Browser mode supports
            viewing synced libraries in Phase B.
          </span>
        </div>
      )}

      {error && (
        <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
          <span>{error}</span>
          <button type="button" onClick={library.clearError} className={styles.btn}>
            Dismiss
          </button>
        </div>
      )}

      {exportResult && exportResult.files.length > 0 && (
        <div className={`${styles.banner} ${styles.bannerSuccess}`}>
          <div className={styles.bannerBody}>
            <strong>Exported Roland V51 WAV pair (flat click default):</strong>
            <ul className={styles.fileList}>
              {exportResult.files.map((filePath) => (
                <li key={filePath}>{filePath}</li>
              ))}
            </ul>
          </div>
          <button type="button" onClick={library.clearExportResult} className={styles.btn}>
            Dismiss
          </button>
        </div>
      )}

      {isLoading ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>Scanning local track bundles…</p>
        </div>
      ) : tracks.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No backing tracks imported yet</p>
          <p className={styles.emptyText}>
            Import a local audio file (FLAC, M4A, WAV, or MP3) to extract its BeatMap in ~1.5 s so
            you can verify click alignment right away while fast demucs-mlx builds drumless stems
            in the background (~6 s on Apple Silicon; optional High Quality BS-Roformer-SW upgrade
            available per track).
          </p>
          {supportsLocalExtraction && (
            <button
              type="button"
              onClick={() => void library.pickAndImportLocalFile()}
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={isImporting}
            >
              {isImporting ? 'Extracting BeatMap…' : 'Import Local Audio…'}
            </button>
          )}
        </div>
      ) : (
        <div className={styles.grid}>
          {tracks.map((track) => {
            const job = jobsByTrackId[track.trackId];
            const isJobRunning = job?.status === 'running';
            const isBusy = busyTrackIds.has(track.trackId);
            const bpmSummary = formatBpmSummary(track);
            const canPlay = track.hasNoDrumsStem || track.hasSourceAudio;
            const pct = job ? Math.round(Math.max(0, Math.min(1, job.progress01)) * 100) : 0;

            return (
              <article key={track.trackId} className={styles.card}>
                <div className={styles.cardTop}>
                  <div className={styles.cardHeading}>
                    <h2 className={styles.cardTitle} title={track.title}>
                      {track.title}
                    </h2>
                    {track.artist && (
                      <p className={styles.cardArtist} title={track.artist}>
                        {track.artist}
                      </p>
                    )}
                  </div>
                  <span className={styles.duration}>{formatDuration(track.durationSec)}</span>
                </div>

                <div className={styles.pillRow}>
                  <span
                    className={`${styles.pill} ${
                      track.activeBeatMapStatus === 'approved'
                        ? styles.pillApproved
                        : styles.pillDraft
                    }`}
                  >
                    {track.activeBeatMapStatus === 'approved' ? 'APPROVED' : 'DRAFT'} r
                    {track.activeBeatMapRevision}
                  </span>
                  {bpmSummary && (
                    <span className={`${styles.pill} ${styles.pillMono}`}>{bpmSummary}</span>
                  )}
                  {track.flagCount > 0 && (
                    <span className={`${styles.pill} ${styles.pillWarning}`}>
                      {track.flagCount} {track.flagCount === 1 ? 'flag' : 'flags'}
                    </span>
                  )}
                </div>

                <div className={styles.stemRow}>
                  <div className={styles.stemHeader}>
                    <span className={styles.stemLabel}>
                      {isJobRunning
                        ? `${stageLabel(job)} · ${pct}%`
                        : track.hasNoDrumsStem
                          ? 'Drumless Ready'
                          : 'Original Only'}
                    </span>
                    {!isJobRunning && (
                      <span
                        className={`${styles.pill} ${
                          track.hasNoDrumsStem ? styles.pillReady : styles.pillDraft
                        }`}
                      >
                        {track.hasNoDrumsStem ? stemTierLabel(track) : 'Needs separation'}
                      </span>
                    )}
                  </div>
                  {isJobRunning ? (
                    <>
                      <div className={styles.progressTrack} role="progressbar" aria-valuenow={pct}>
                        <div className={styles.progressFill} style={{ width: `${pct}%` }} />
                      </div>
                      <span className={styles.stemMsg}>{job.message}</span>
                    </>
                  ) : !track.hasNoDrumsStem && track.hasSourceAudio && supportsLocalExtraction ? (
                    <div className={styles.cardActions}>
                      <button
                        type="button"
                        onClick={() => void library.startStemSeparation(track.trackId, 'preview')}
                        className={styles.btn}
                        disabled={isBusy}
                      >
                        Separate Stems
                      </button>
                      <button
                        type="button"
                        onClick={() => void library.startStemSeparation(track.trackId, 'quality')}
                        className={styles.btn}
                        disabled={isBusy}
                      >
                        High Quality (BS-Roformer)
                      </button>
                    </div>
                  ) : track.hasNoDrumsStem &&
                    track.stemTier !== 'quality' &&
                    track.hasSourceAudio &&
                    supportsLocalExtraction ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => void library.startStemSeparation(track.trackId, 'quality')}
                        className={styles.btn}
                        disabled={isBusy}
                      >
                        Re-separate (High Quality)
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className={styles.cardActions}>
                  <button
                    type="button"
                    onClick={() => onPracticeTrack(track.trackId)}
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={!canPlay}
                  >
                    Practice
                  </button>
                  <button
                    type="button"
                    onClick={() => onVerifyClick(track.trackId)}
                    className={styles.btn}
                  >
                    Verify Click
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void library.exportV51Wav(track.trackId, { accentDownbeat: false })
                    }
                    className={styles.btn}
                    disabled={!supportsLocalExtraction || !canPlay || isBusy || isJobRunning}
                  >
                    Export V51 WAV
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export interface ClickApprovalStubViewProps {
  readonly trackId: string;
  readonly library: TrackLibraryControllerState;
  readonly onBackToTracks: () => void;
  readonly onPracticeTrack: (trackId: string) => void;
}

export function ClickApprovalStubView({
  trackId,
  library,
  onBackToTracks,
  onPracticeTrack,
}: ClickApprovalStubViewProps) {
  const [manifest, setManifest] = useState<TrackManifest | null>(null);
  const [beatMap, setBeatMap] = useState<BeatMapV1 | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void Promise.all([library.getTrack(trackId), library.getBeatMap(trackId, 'latest')])
      .then(([m, bm]) => {
        if (cancelled) return;
        setManifest(m);
        setBeatMap(bm);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [library, trackId]);

  return (
    <section className={styles.view} aria-label="Click Approval Preview">
      <div className={styles.headerBar}>
        <div className={styles.headerLeft}>
          <button type="button" onClick={onBackToTracks} className={styles.btn}>
            ← Track Library
          </button>
          <div>
            <h1 className={styles.title}>{manifest?.title ?? trackId}</h1>
            <p className={styles.subtitle}>
              Click Approval Workbench (I6) — layout &amp; controls pending design iteration
            </p>
          </div>
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            onClick={() => onPracticeTrack(trackId)}
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={!beatMap}
          >
            Practice Now
          </button>
        </div>
      </div>

      <div className={styles.stubCard}>
        {loading ? (
          <p className={styles.stubNote}>Loading BeatMap…</p>
        ) : !beatMap ? (
          <p className={styles.stubNote}>No BeatMap found for {trackId}.</p>
        ) : (
          <>
            <div className={styles.stubMeta}>
              <span
                className={`${styles.pill} ${
                  beatMap.status === 'approved' ? styles.pillApproved : styles.pillDraft
                }`}
              >
                {beatMap.status === 'approved' ? 'APPROVED' : 'DRAFT'} r{beatMap.revision}
              </span>
              <span className={`${styles.pill} ${styles.pillMono}`}>
                {beatMap.gridInfo.medianBpm.toFixed(1)} BPM ({beatMap.gridInfo.chosenMode})
              </span>
              <span className={styles.pill}>{beatMap.beats.length} beats</span>
              <span className={styles.pill}>{beatMap.flaggedRegions.length} flags</span>
              <span className={styles.pill}>
                Accent Beat 1: {beatMap.solverKnobs.defaultClickStyle.accentDownbeat ? 'On' : 'Off'}
              </span>
            </div>
            <p className={styles.stubNote}>
              The full I6 waveform editor, anchor pinning, section split, and audition mixer will
              be built after iterating on layout and control placement. You can already load and
              practice this track in Live Practice.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

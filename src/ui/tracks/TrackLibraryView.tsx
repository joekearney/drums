import { useMemo, useState } from 'react';
import {
  buildPlexWebAlbumUrl,
  isPlexConnected,
  type PlexCatalogControllerState,
} from '../../app/usePlexCatalog';
import {
  filterTracks,
  formatTrackBpm,
  formatTrackBpmTooltip,
  formatTrackDuration,
  formatTrackStemLabel,
  formatTrackStemTooltip,
  type ExtractionJobEvent,
  type TrackLibraryControllerState,
  type TrackSummary,
} from '../../app/useTrackLibrary';
import { PlexBrowserPanel } from './PlexBrowserPanel';
import { PlexConnectionPanel } from './PlexConnectionPanel';
import styles from './TrackLibraryView.module.css';

function stageLabel(job: ExtractionJobEvent): string {
  switch (job.stage) {
    case 'download-source':
      return 'Downloading from Plex';
    case 'extract-beatmap':
      return 'Extracting BeatMap';
    case 'separate-stems':
      return 'Preparing Drumless';
    case 'export-v51-wav':
      return 'Exporting V51 WAV';
  }
}

function trackSubtitle(track: TrackSummary): string | null {
  const parts: string[] = [];
  if (track.artist) parts.push(track.artist);
  if (track.album) parts.push(track.album);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function PlexIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path d="M4.25 2.25h3.9L12.75 8l-4.6 5.75h-3.9L8.85 8 4.25 2.25Z" fill="currentColor" />
    </svg>
  );
}

function LocalFileIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4 2.25h5l3 3v8.5H4V2.25Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M8.75 2.5v3h3"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M6.25 9.25h3.5M6.25 11.25h2.25" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

function FolderIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SearchIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.4 10.4 3.1 3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CardsIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="2.5" width="5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="2" y="9" width="5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="9" width="5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function ListIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M5.5 4h8M5.5 8h8M5.5 12h8"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="2.75" cy="4" r="0.95" fill="currentColor" />
      <circle cx="2.75" cy="8" r="0.95" fill="currentColor" />
      <circle cx="2.75" cy="12" r="0.95" fill="currentColor" />
    </svg>
  );
}

export interface TrackLibraryViewProps {
  readonly library: TrackLibraryControllerState;
  readonly plex?: PlexCatalogControllerState;
  readonly onBackToLive: () => void;
  readonly onPracticeTrack: (trackId: string) => void;
  readonly onVerifyClick: (trackId: string) => void;
}

export function TrackLibraryView({
  library,
  plex,
  onBackToLive,
  onPracticeTrack,
  onVerifyClick,
}: TrackLibraryViewProps) {
  const [activeTab, setActiveTab] = useState<'prepared' | 'plex'>('prepared');
  const showPlexTab = Boolean(plex?.supported);
  const currentTab = showPlexTab ? activeTab : 'prepared';

  const {
    supportsLocalExtraction,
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
  } = library;

  const filteredTracks = useMemo(() => filterTracks(tracks, filterQuery), [tracks, filterQuery]);
  const isFiltering = filterQuery.trim().length > 0;

  const renderSourceBadge = (
    track: TrackSummary,
    opts: { readonly showStaticFallback: boolean },
  ) => {
    const plexSource = track.plexSource;
    if (plexSource) {
      const href = buildPlexWebAlbumUrl(plexSource, plex?.connectionState);
      const label = track.album ? `Open “${track.album}” in Plex` : 'Open album in Plex';
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.plexBadge}
          title={label}
          aria-label={label}
          onClick={(e) => {
            if (plex?.supported) {
              e.preventDefault();
              void plex.openAlbumInWeb(plexSource, track.trackId);
            }
          }}
        >
          <PlexIcon />
        </a>
      );
    }

    if (track.localSourcePath && supportsLocalExtraction) {
      return (
        <button
          type="button"
          className={styles.finderBadge}
          title={`Open in Finder: ${track.localSourcePath}`}
          aria-label="Reveal source folder in Finder"
          onClick={() => void library.revealSourceInFinder(track.trackId)}
        >
          <FolderIcon />
        </button>
      );
    }

    if (opts.showStaticFallback) {
      return (
        <span className={styles.localBadge} title="Local file" aria-label="Local file">
          <LocalFileIcon />
        </span>
      );
    }

    return null;
  };

  const renderTrackActions = (track: TrackSummary, compact: boolean) => {
    const job = jobsByTrackId[track.trackId];
    const isJobRunning = job?.status === 'running';
    const isBusy = busyTrackIds.has(track.trackId);
    const canPlay = track.hasNoDrumsStem || track.hasSourceAudio;

    return (
      <>
        <button
          type="button"
          onClick={() => onPracticeTrack(track.trackId)}
          className={`${styles.btn} ${compact ? styles.btnCompact : ''} ${styles.btnPrimary}`}
          disabled={!canPlay}
        >
          Practice
        </button>
        <button
          type="button"
          onClick={() => onVerifyClick(track.trackId)}
          className={`${styles.btn} ${compact ? styles.btnCompact : ''}`}
        >
          Edit Click
        </button>
        {!isJobRunning &&
          !track.hasNoDrumsStem &&
          track.hasSourceAudio &&
          supportsLocalExtraction && (
            <>
              <button
                type="button"
                onClick={() => void library.startStemSeparation(track.trackId, 'preview')}
                className={`${styles.btn} ${compact ? styles.btnCompact : ''}`}
                disabled={isBusy}
              >
                {compact ? 'Separate' : 'Separate Stems'}
              </button>
              <button
                type="button"
                onClick={() => void library.startStemSeparation(track.trackId, 'quality')}
                className={`${styles.btn} ${compact ? styles.btnCompact : ''}`}
                disabled={isBusy}
                title="Separate with High Quality BS-Roformer-SW"
              >
                {compact ? 'HQ' : 'HQ Stems'}
              </button>
            </>
          )}
        {!isJobRunning &&
          track.hasNoDrumsStem &&
          track.stemTier !== 'quality' &&
          track.hasSourceAudio &&
          supportsLocalExtraction && (
            <button
              type="button"
              onClick={() => void library.startStemSeparation(track.trackId, 'quality')}
              className={`${styles.btn} ${compact ? styles.btnCompact : ''}`}
              disabled={isBusy}
              title="Re-separate with High Quality BS-Roformer-SW"
            >
              Upgrade to HQ
            </button>
          )}
        {track.sourceManagedByApp && track.hasSourceAudio && supportsLocalExtraction && (
          <button
            type="button"
            onClick={() => void library.clearCachedSource(track.trackId)}
            className={`${styles.btn} ${compact ? styles.btnCompact : ''}`}
            disabled={isBusy || isJobRunning}
            title="Delete cached Plex download; drumless stems and BeatMap remain playable"
          >
            Clear source
          </button>
        )}
      </>
    );
  };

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
          {showPlexTab && (
            <div className={styles.tabGroup} role="tablist" aria-label="Track library source">
              <button
                type="button"
                role="tab"
                aria-selected={currentTab === 'prepared'}
                className={`${styles.tabBtn} ${currentTab === 'prepared' ? styles.tabBtnActive : ''}`}
                onClick={() => setActiveTab('prepared')}
              >
                Prepared ({tracks.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={currentTab === 'plex'}
                className={`${styles.tabBtn} ${currentTab === 'plex' ? styles.tabBtnActive : ''}`}
                onClick={() => setActiveTab('plex')}
              >
                <PlexIcon className={styles.tabIcon} />
                Plex
              </button>
            </div>
          )}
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

      {currentTab === 'plex' && plex?.supported ? (
        <>
          <PlexConnectionPanel plex={plex} />
          {isPlexConnected(plex.connectionState) && plex.connectionState?.selectedLibraryId && (
            <PlexBrowserPanel
              plex={plex}
              library={library}
              onPracticeTrack={onPracticeTrack}
              onVerifyClick={onVerifyClick}
            />
          )}
        </>
      ) : isLoading ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>Scanning local track bundles…</p>
        </div>
      ) : tracks.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No backing tracks imported yet</p>
          <p className={styles.emptyText}>
            Import a local audio file (FLAC, M4A, WAV, or MP3) to extract its BeatMap in ~1.5 s so
            you can edit click alignment right away while fast demucs-mlx builds drumless stems in
            the background (~6 s on Apple Silicon; optional High Quality BS-Roformer-SW upgrade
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
        <>
          <div className={styles.toolbar}>
            <div className={styles.filterGroup}>
              <div className={styles.filterWrap}>
                <SearchIcon className={styles.searchIcon} />
                <input
                  type="search"
                  className={styles.filterInput}
                  aria-label="Filter tracks"
                  placeholder="Filter by title, artist, album, BPM, status, codec…"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                />
                {isFiltering && (
                  <button
                    type="button"
                    className={styles.filterClearBtn}
                    onClick={() => setFilterQuery('')}
                    aria-label="Clear filter"
                    title="Clear filter"
                  >
                    ×
                  </button>
                )}
              </div>
              {isFiltering && (
                <span className={styles.filterCount}>
                  Showing {filteredTracks.length} of {tracks.length}
                </span>
              )}
            </div>

            <div className={styles.viewToggle} role="group" aria-label="Tracks view mode">
              <button
                type="button"
                className={`${styles.viewToggleBtn} ${viewMode === 'cards' ? styles.viewToggleBtnActive : ''}`}
                aria-pressed={viewMode === 'cards'}
                onClick={() => setViewMode('cards')}
              >
                <CardsIcon />
                Cards
              </button>
              <button
                type="button"
                className={`${styles.viewToggleBtn} ${viewMode === 'list' ? styles.viewToggleBtnActive : ''}`}
                aria-pressed={viewMode === 'list'}
                onClick={() => setViewMode('list')}
              >
                <ListIcon />
                List
              </button>
            </div>
          </div>

          {filteredTracks.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>No tracks match “{filterQuery.trim()}”</p>
              <button type="button" className={styles.btn} onClick={() => setFilterQuery('')}>
                Clear filter
              </button>
            </div>
          ) : viewMode === 'cards' ? (
            <div className={styles.grid}>
              {filteredTracks.map((track) => {
                const job = jobsByTrackId[track.trackId];
                const isJobRunning = job?.status === 'running';
                const bpmSummary = formatTrackBpm(track);
                const subtitle = trackSubtitle(track);
                const pct = job ? Math.round(Math.max(0, Math.min(1, job.progress01)) * 100) : 0;

                return (
                  <article key={track.trackId} className={styles.card}>
                    <div className={styles.cardTop}>
                      <div className={styles.cardHeading}>
                        <h2 className={styles.cardTitle} title={track.title}>
                          {track.title}
                        </h2>
                        {subtitle && (
                          <p className={styles.cardSubtitle} title={subtitle}>
                            {subtitle}
                          </p>
                        )}
                      </div>
                      <div className={styles.cardMetaRight}>
                        {renderSourceBadge(track, { showStaticFallback: false })}
                        <span className={styles.duration}>
                          {formatTrackDuration(track.durationSec)}
                        </span>
                      </div>
                    </div>

                    <div className={styles.pillRow}>
                      {track.activeBeatMapStatus !== 'approved' && (
                        <span
                          className={`${styles.pill} ${styles.pillStatus} ${styles.pillDraft}`}
                          title={`BeatMap revision ${track.activeBeatMapRevision}`}
                        >
                          Draft
                        </span>
                      )}
                      {bpmSummary && (
                        <span
                          className={`${styles.pill} ${styles.pillMono}`}
                          title={formatTrackBpmTooltip(track)}
                        >
                          {bpmSummary}
                        </span>
                      )}
                      {!isJobRunning && (
                        <span
                          className={`${styles.pill} ${
                            track.hasNoDrumsStem ? styles.pillReady : styles.pillWarning
                          }`}
                          title={formatTrackStemTooltip(track)}
                        >
                          {formatTrackStemLabel(track)}
                        </span>
                      )}
                      {track.flagCount > 0 && (
                        <span className={`${styles.pill} ${styles.pillWarning}`}>
                          {track.flagCount} {track.flagCount === 1 ? 'flag' : 'flags'}
                        </span>
                      )}
                      {track.plexSource && !track.hasSourceAudio && (
                        <span className={`${styles.pill} ${styles.pillMuted}`}>Source cleared</span>
                      )}
                    </div>

                    <div className={styles.cardFooter}>
                      {isJobRunning && (
                        <div className={styles.progressBlock}>
                          <div className={styles.progressHeader}>
                            <span className={styles.progressLabel}>
                              {stageLabel(job)} · {pct}%
                            </span>
                            {job.message && <span className={styles.stemMsg}>{job.message}</span>}
                          </div>
                          <div
                            className={styles.progressTrack}
                            role="progressbar"
                            aria-valuenow={pct}
                          >
                            <div className={styles.progressFill} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      )}
                      <div className={styles.cardActions}>{renderTrackActions(track, false)}</div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.trackTable}>
                <thead>
                  <tr>
                    <th className={styles.colSource}>Src</th>
                    <th className={styles.colTrack}>Track</th>
                    <th className={styles.colTime}>Time</th>
                    <th className={styles.colStatus}>Status</th>
                    <th className={styles.colTempo}>Tempo</th>
                    <th className={styles.colStems}>Stems</th>
                    <th className={styles.colActions}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTracks.map((track) => {
                    const job = jobsByTrackId[track.trackId];
                    const isJobRunning = job?.status === 'running';
                    const bpmSummary = formatTrackBpm(track);
                    const subtitle = trackSubtitle(track);
                    const pct = job
                      ? Math.round(Math.max(0, Math.min(1, job.progress01)) * 100)
                      : 0;

                    return (
                      <tr key={track.trackId} className={styles.trackRow}>
                        <td className={styles.colSource}>
                          {renderSourceBadge(track, { showStaticFallback: true })}
                        </td>
                        <td className={styles.colTrack}>
                          <div className={styles.tableTitle} title={track.title}>
                            {track.title}
                          </div>
                          {subtitle && (
                            <div className={styles.tableSubtitle} title={subtitle}>
                              {subtitle}
                            </div>
                          )}
                        </td>
                        <td className={`${styles.colTime} ${styles.duration}`}>
                          {formatTrackDuration(track.durationSec)}
                        </td>
                        <td className={styles.colStatus}>
                          <div className={styles.tablePillGroup}>
                            <span
                              className={`${styles.pill} ${styles.pillStatus} ${
                                track.activeBeatMapStatus === 'approved'
                                  ? styles.pillApproved
                                  : styles.pillDraft
                              }`}
                              title={`BeatMap revision ${track.activeBeatMapRevision}`}
                            >
                              {track.activeBeatMapStatus === 'approved' ? 'Approved' : 'Draft'}
                            </span>
                            {track.flagCount > 0 && (
                              <span className={`${styles.pill} ${styles.pillWarning}`}>
                                {track.flagCount} {track.flagCount === 1 ? 'flag' : 'flags'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className={styles.colTempo}>
                          {bpmSummary ? (
                            <span className={styles.tableMono} title={formatTrackBpmTooltip(track)}>
                              {bpmSummary}
                            </span>
                          ) : (
                            <span className={styles.tableDash}>—</span>
                          )}
                        </td>
                        <td className={styles.colStems}>
                          {isJobRunning ? (
                            <div className={styles.tableProgress}>
                              <span className={styles.progressLabel}>
                                {stageLabel(job)} · {pct}%
                              </span>
                              <div
                                className={styles.progressTrack}
                                role="progressbar"
                                aria-valuenow={pct}
                              >
                                <div className={styles.progressFill} style={{ width: `${pct}%` }} />
                              </div>
                            </div>
                          ) : (
                            <div className={styles.tablePillGroup}>
                              <span
                                className={`${styles.pill} ${
                                  track.hasNoDrumsStem ? styles.pillReady : styles.pillWarning
                                }`}
                                title={formatTrackStemTooltip(track)}
                              >
                                {formatTrackStemLabel(track)}
                              </span>
                              {track.plexSource && !track.hasSourceAudio && (
                                <span className={`${styles.pill} ${styles.pillMuted}`}>
                                  Source cleared
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className={styles.colActions}>
                          <div className={styles.tableActions}>
                            {renderTrackActions(track, true)}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

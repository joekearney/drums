import {
  findPreparedTrackForPlexItem,
  formatFileSizeMb,
  formatPlexAudioBadge,
  getPlexImportJobForRatingKey,
  type PlexCatalogControllerState,
  type PlexTrackItem,
} from '../../app/usePlexCatalog';
import type { ExtractionJobEvent, TrackLibraryControllerState } from '../../app/useTrackLibrary';
import styles from './PlexBrowserPanel.module.css';

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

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

export interface PlexBrowserPanelProps {
  readonly plex: PlexCatalogControllerState;
  readonly library: TrackLibraryControllerState;
  readonly onPracticeTrack: (trackId: string) => void;
  readonly onVerifyClick: (trackId: string) => void;
}

export function PlexBrowserPanel({
  plex,
  library,
  onPracticeTrack,
  onVerifyClick,
}: PlexBrowserPanelProps) {
  const activeServerId = plex.connectionState?.selectedServerId ?? null;
  const trimmedSearch = plex.searchQuery.trim();
  const isSearchMode = trimmedSearch.length > 0;

  const renderTrackRow = (track: PlexTrackItem, opts: { readonly showArtistAlbum: boolean }) => {
    const prepared = findPreparedTrackForPlexItem(track, library.tracks, activeServerId);
    const job = getPlexImportJobForRatingKey(track.ratingKey, prepared, library.jobsByTrackId);
    const isRunning = job?.status === 'running';
    const isImporting = plex.importingRatingKeys.has(track.ratingKey);
    const pct = job ? Math.round(Math.max(0, Math.min(1, job.progress01)) * 100) : 0;
    const sizeLabel = formatFileSizeMb(track.fileSizeBytes);
    const canPlayPrepared = Boolean(
      prepared && (prepared.hasNoDrumsStem || prepared.hasSourceAudio),
    );
    const showArtistOnAlbum =
      !opts.showArtistAlbum &&
      plex.selectedAlbum &&
      track.artist &&
      track.artist.toLowerCase() !== plex.selectedAlbum.artistTitle.toLowerCase();

    return (
      <div key={track.ratingKey} className={styles.trackRow}>
        <div className={styles.trackMain}>
          {!opts.showArtistAlbum && (
            <span className={styles.trackNum}>{track.trackNumber ?? ''}</span>
          )}
          <div className={styles.trackMeta}>
            <span className={styles.trackTitle} title={track.title}>
              {track.title}
            </span>
            <div className={styles.trackSubRow}>
              {opts.showArtistAlbum && (
                <span>
                  {track.artist}
                  {track.album ? ` · ${track.album}` : ''}
                </span>
              )}
              {showArtistOnAlbum && <span>{track.artist}</span>}
              <span className={styles.mono}>{formatDuration(track.durationSec)}</span>
              <span className={styles.mono}>{formatPlexAudioBadge(track)}</span>
              {sizeLabel && <span className={styles.mono}>{sizeLabel}</span>}
            </div>
          </div>
        </div>

        <div className={styles.trackActions}>
          {!track.eligible ? (
            <span
              className={`${styles.pill} ${styles.pillWarning}`}
              title={track.ineligibleReason ?? 'Unsupported file format'}
            >
              {track.ineligibleReason ?? 'Unsupported format'}
            </span>
          ) : isRunning || isImporting ? (
            <div className={styles.progressWrap}>
              <span className={styles.progressLabel}>
                {isRunning && job ? `${stageLabel(job)} · ${pct}%` : 'Starting download…'}
              </span>
              <div className={styles.progressTrack} role="progressbar" aria-valuenow={pct}>
                <div className={styles.progressFill} style={{ width: `${pct}%` }} />
              </div>
            </div>
          ) : prepared ? (
            <>
              <span
                className={`${styles.pill} ${
                  prepared.activeBeatMapStatus === 'approved'
                    ? styles.pillApproved
                    : styles.pillDraft
                }`}
                title={`BeatMap revision ${prepared.activeBeatMapRevision}`}
              >
                {prepared.activeBeatMapStatus === 'approved' ? 'Approved' : 'Draft'}
              </span>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => onPracticeTrack(prepared.trackId)}
                disabled={!canPlayPrepared}
              >
                Practice
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() => onVerifyClick(prepared.trackId)}
              >
                Edit Click
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void plex.importTrack(track.ratingKey)}
            >
              Prepare
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className={styles.browser}>
      <div className={styles.searchBar}>
        <input
          type="search"
          aria-label="Search Plex music library"
          className={styles.input}
          placeholder="Search artists, albums, or tracks…"
          value={plex.searchQuery}
          onChange={(e) => plex.setSearchQuery(e.target.value)}
        />
        {isSearchMode && (
          <button type="button" className={styles.btn} onClick={() => plex.setSearchQuery('')}>
            Clear Search
          </button>
        )}
      </div>

      {isSearchMode ? (
        plex.isSearching ? (
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>Searching Plex…</p>
          </div>
        ) : !plex.searchResults ||
          (plex.searchResults.artists.length === 0 &&
            plex.searchResults.albums.length === 0 &&
            plex.searchResults.tracks.length === 0) ? (
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>No matches found</p>
            <p className={styles.emptyText}>
              No artists, albums, or tracks matched “{trimmedSearch}”.
            </p>
          </div>
        ) : (
          <>
            {plex.searchResults.artists.length > 0 && (
              <section className={styles.section}>
                <h2 className={styles.sectionTitle}>Artists</h2>
                <div className={styles.cardGrid}>
                  {plex.searchResults.artists.map((artist) => (
                    <button
                      key={artist.ratingKey}
                      type="button"
                      className={styles.navCard}
                      onClick={() => void plex.openArtist(artist)}
                    >
                      <span className={styles.navTitle}>{artist.title}</span>
                      <span className={styles.navSub}>View albums</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {plex.searchResults.albums.length > 0 && (
              <section className={styles.section}>
                <h2 className={styles.sectionTitle}>Albums</h2>
                <div className={styles.cardGrid}>
                  {plex.searchResults.albums.map((album) => (
                    <button
                      key={album.ratingKey}
                      type="button"
                      className={styles.navCard}
                      onClick={() => void plex.openAlbum(album)}
                    >
                      <span className={styles.navTitle}>{album.title}</span>
                      <span className={styles.navSub}>
                        {album.artistTitle}
                        {album.year ? ` · ${album.year}` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {plex.searchResults.tracks.length > 0 && (
              <section className={styles.section}>
                <h2 className={styles.sectionTitle}>Tracks</h2>
                <div className={styles.trackList}>
                  {plex.searchResults.tracks.map((t) =>
                    renderTrackRow(t, { showArtistAlbum: true }),
                  )}
                </div>
              </section>
            )}
          </>
        )
      ) : (
        <>
          <nav className={styles.breadcrumb} aria-label="Plex library path">
            <button type="button" className={styles.crumbBtn} onClick={plex.backToArtists}>
              All Artists
            </button>
            {plex.selectedArtist && (
              <>
                <span>›</span>
                {plex.browseLevel === 'tracks' ? (
                  <button type="button" className={styles.crumbBtn} onClick={plex.backToAlbums}>
                    {plex.selectedArtist.title}
                  </button>
                ) : (
                  <span className={styles.crumbCurrent}>{plex.selectedArtist.title}</span>
                )}
              </>
            )}
            {plex.selectedAlbum && plex.browseLevel === 'tracks' && (
              <>
                <span>›</span>
                <span className={styles.crumbCurrent}>{plex.selectedAlbum.title}</span>
              </>
            )}
          </nav>

          {plex.browseLevel === 'artists' && (
            <section className={styles.section}>
              <div className={styles.searchBar}>
                <input
                  type="text"
                  aria-label="Filter artists"
                  className={styles.input}
                  placeholder="Filter artists…"
                  value={plex.artistFilter}
                  onChange={(e) => plex.setArtistFilter(e.target.value)}
                />
              </div>

              {plex.isLoadingArtists && plex.artistsPage.items.length === 0 ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>Loading artists…</p>
                </div>
              ) : plex.artistsPage.items.length === 0 ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>No artists found</p>
                </div>
              ) : (
                <>
                  <div className={styles.cardGrid}>
                    {plex.artistsPage.items.map((artist) => (
                      <button
                        key={artist.ratingKey}
                        type="button"
                        className={styles.navCard}
                        onClick={() => void plex.openArtist(artist)}
                      >
                        <span className={styles.navTitle}>{artist.title}</span>
                      </button>
                    ))}
                  </div>
                  <div className={styles.footerBar}>
                    <span>
                      Showing {plex.artistsPage.items.length} of {plex.artistsPage.totalSize}{' '}
                      artists
                    </span>
                    {plex.artistsPage.items.length < plex.artistsPage.totalSize && (
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => void plex.loadMoreArtists()}
                        disabled={plex.isLoadingArtists}
                      >
                        {plex.isLoadingArtists ? 'Loading…' : 'Load more'}
                      </button>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {plex.browseLevel === 'albums' && (
            <section className={styles.section}>
              {plex.isLoadingAlbums ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>Loading albums…</p>
                </div>
              ) : plex.artistAlbums.length === 0 ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>No albums found for this artist</p>
                  <p className={styles.emptyText}>
                    Compilation or guest artists may have tracks inside other albums in Plex rather
                    than standalone album entries.
                  </p>
                  {plex.selectedArtist && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={() => plex.setSearchQuery(plex.selectedArtist!.title)}
                    >
                      Search tracks by {plex.selectedArtist.title}
                    </button>
                  )}
                </div>
              ) : (
                <div className={styles.cardGrid}>
                  {plex.artistAlbums.map((album) => (
                    <button
                      key={album.ratingKey}
                      type="button"
                      className={styles.navCard}
                      onClick={() => void plex.openAlbum(album)}
                    >
                      <span className={styles.navTitle}>{album.title}</span>
                      {album.year && <span className={styles.navSub}>{album.year}</span>}
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {plex.browseLevel === 'tracks' && (
            <section className={styles.section}>
              {plex.isLoadingTracks ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>Loading tracks…</p>
                </div>
              ) : plex.albumTracks.length === 0 ? (
                <div className={styles.emptyState}>
                  <p className={styles.emptyTitle}>No tracks found in this album</p>
                </div>
              ) : (
                <div className={styles.trackList}>
                  {plex.albumTracks.map((t) => renderTrackRow(t, { showArtistAlbum: false }))}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}

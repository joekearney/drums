import type {
  ExtractionJobEvent,
  PlexConnectionKind,
  PlexConnectionState,
  PlexSourceProvenance,
  PlexTrackItem,
  TrackSummary,
} from '../platform';

/**
 * Normalize track/artist/album text for resilient fallback matching across
 * Plex metadata and local tags (handles curly apostrophes, punctuation, spacing).
 */
export function normalizeMetadataKey(value: string | null | undefined): string {
  if (!value) {
    return '';
  }
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Match a Plex track against already-prepared local bundles before downloading.
 * Priority:
 *   1. Exact `(serverMachineId, ratingKey)` match
 *   2. Exact `guid` match (survives server rescans / ratingKey shifts)
 *   3. Fallback normalized `(title, artist, album)` + `durationSec` within ±1.5 s
 */
export function findPreparedTrackForPlexItem(
  plexTrack: PlexTrackItem,
  preparedTracks: readonly TrackSummary[],
  activeServerId: string | null,
): TrackSummary | null {
  // 1. (serverMachineId, ratingKey)
  for (const track of preparedTracks) {
    const src = track.plexSource;
    if (!src) {
      continue;
    }
    if (
      src.ratingKey === plexTrack.ratingKey &&
      (!activeServerId || src.serverMachineId === activeServerId)
    ) {
      return track;
    }
  }

  // 2. guid
  const targetGuid = plexTrack.guid?.trim() || '';
  if (targetGuid) {
    for (const track of preparedTracks) {
      const srcGuid = track.plexSource?.guid?.trim() || '';
      if (srcGuid && srcGuid === targetGuid) {
        return track;
      }
    }
  }

  // 3. Fallback normalized metadata + duration tolerance
  const targetTitle = normalizeMetadataKey(plexTrack.title);
  const targetArtist = normalizeMetadataKey(plexTrack.artist);
  const targetAlbum = normalizeMetadataKey(plexTrack.album);
  if (!targetTitle || !targetArtist) {
    return null;
  }

  for (const track of preparedTracks) {
    if (normalizeMetadataKey(track.title) !== targetTitle) {
      continue;
    }
    if (normalizeMetadataKey(track.artist) !== targetArtist) {
      continue;
    }
    const trackAlbum = normalizeMetadataKey(track.album);
    const albumMatches =
      (!targetAlbum && !trackAlbum) || (targetAlbum !== '' && trackAlbum === targetAlbum);
    if (!albumMatches) {
      continue;
    }
    if (Math.abs(track.durationSec - plexTrack.durationSec) <= 1.5) {
      return track;
    }
  }

  return null;
}

/**
 * Look up the active or most recent extraction/download job for a Plex track row.
 * Prioritizes the in-flight `plex-<ratingKey>` download event before falling back
 * to the canonical `trk-<hash>` extraction/separation event.
 */
export function getPlexImportJobForRatingKey(
  ratingKey: string,
  preparedTrack: TrackSummary | null,
  jobsByTrackId: Readonly<Record<string, ExtractionJobEvent>>,
): ExtractionJobEvent | null {
  const dlJob = jobsByTrackId[`plex-${ratingKey}`];
  if (dlJob && dlJob.status === 'running') {
    return dlJob;
  }
  if (preparedTrack) {
    const trackJob = jobsByTrackId[preparedTrack.trackId];
    if (trackJob) {
      return trackJob;
    }
  }
  return dlJob ?? null;
}

export function formatPlexAudioBadge(track: PlexTrackItem): string {
  const parts: string[] = [];
  if (track.audioCodec) {
    parts.push(track.audioCodec.toUpperCase());
  }
  if (track.samplingRate && track.samplingRate > 0) {
    const khz = track.samplingRate / 1000;
    parts.push(`${Number.isInteger(khz) ? khz.toFixed(0) : khz.toFixed(1)} kHz`);
  }
  if (track.bitrate && track.bitrate > 0) {
    parts.push(`${track.bitrate} kbps`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Audio';
}

export function formatFileSizeMb(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) {
    return '< 0.1 MB';
  }
  return `${mb.toFixed(1)} MB`;
}

export function formatConnectionKindLabel(kind: PlexConnectionKind | null): string {
  switch (kind) {
    case 'custom':
      return 'Custom / Tailscale';
    case 'local':
      return 'Local LAN';
    case 'remote':
      return 'Remote Direct';
    case 'relay':
      return 'Plex Relay (throttled)';
    case null:
      return 'Disconnected';
  }
}

export function formatConnectionOrigin(state: PlexConnectionState | null): string | null {
  if (!isPlexConnected(state) || !state) {
    return null;
  }
  switch (state.connectionKind) {
    case 'custom':
      return state.accountName ? 'Your custom Server URL override' : 'Your configured Server URL';
    case 'local':
      return state.activeBaseUrl?.startsWith('http://')
        ? 'Auto-discovered from your Plex account (plex.tv) — direct local HTTP fallback'
        : 'Auto-discovered from your Plex account (plex.tv) — local address';
    case 'remote':
      return 'Auto-discovered from your Plex account (plex.tv) — server advertised address';
    case 'relay':
      return 'Auto-discovered from your Plex account (plex.tv) — Plex Relay (approved)';
    case null:
      return 'Connected';
  }
}

export function isPlexConnected(state: PlexConnectionState | null): boolean {
  return state?.authStatus === 'signed-in' && Boolean(state.activeBaseUrl);
}

/**
 * Build a Plex Web URL targeting the track's album/release (`parentRatingKey`),
 * falling back to `ratingKey` when album key isn't persisted yet.
 */
export function buildPlexWebAlbumUrl(
  plexSource: PlexSourceProvenance,
  connectionState?: PlexConnectionState | null,
): string {
  const key = plexSource.parentRatingKey?.trim() || plexSource.ratingKey.trim();
  const encodedServer = encodeURIComponent(plexSource.serverMachineId.trim());
  const encodedKey = encodeURIComponent(`/library/metadata/${key}`);

  if (
    connectionState?.connectionKind === 'custom' &&
    connectionState.accountName === null &&
    connectionState.activeBaseUrl
  ) {
    const base = connectionState.activeBaseUrl.trim().replace(/\/+$/, '');
    return `${base}/web/index.html#!/server/${encodedServer}/details?key=${encodedKey}`;
  }

  return `https://app.plex.tv/desktop/#!/server/${encodedServer}/details?key=${encodedKey}`;
}

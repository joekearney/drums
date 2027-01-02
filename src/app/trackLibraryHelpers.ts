import type { TrackSummary } from '../platform';

export type TrackLibraryViewMode = 'cards' | 'list';

export function formatTrackDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatTrackBpm(track: TrackSummary): string | null {
  if (track.medianBpm === null) return null;
  const bpm = Math.round(track.medianBpm);
  if (track.chosenMode === 'constant-grid') {
    return `${bpm} BPM · grid`;
  }
  return `~${bpm} BPM · adaptive`;
}

export function formatTrackBpmTooltip(track: TrackSummary): string | undefined {
  if (track.medianBpm === null || track.chosenMode === 'constant-grid') {
    return undefined;
  }
  const min = track.bpmMin ?? track.medianBpm;
  const max = track.bpmMax ?? track.medianBpm;
  if (Math.round(max) - Math.round(min) >= 2) {
    return `Adaptive tempo · ${Math.round(min)}–${Math.round(max)} BPM range (median ${Math.round(track.medianBpm)} BPM)`;
  }
  return undefined;
}

export function formatTrackStemLabel(track: TrackSummary): string {
  if (!track.hasNoDrumsStem) {
    return 'Needs separation';
  }
  if (track.stemTier === 'quality' || track.stemSeparator === 'bs-roformer-sw') {
    return 'BS-Roformer HQ';
  }
  if (track.stemSeparator === 'htdemucs-pytorch') {
    return 'Demucs PyTorch';
  }
  if (track.stemTier === 'preview' || track.stemSeparator === 'demucs-mlx-htdemucs') {
    return 'Demucs MLX';
  }
  return track.hasDrumsStem ? 'No Drums + Drums' : 'No Drums';
}

export function formatTrackStemTooltip(track: TrackSummary): string {
  if (!track.hasNoDrumsStem) {
    return 'Stems have not been separated yet; only the original mix is available.';
  }
  if (track.stemTier === 'quality' || track.stemSeparator === 'bs-roformer-sw') {
    return 'High-quality drum separation via BS-Roformer-SW (6-stem neural separator). Cleaner cymbal and bleed isolation than the fast Demucs MLX preview.';
  }
  if (track.stemSeparator === 'htdemucs-pytorch') {
    return 'Drum separation via Demucs (htdemucs_ft on PyTorch).';
  }
  if (track.stemTier === 'preview' || track.stemSeparator === 'demucs-mlx-htdemucs') {
    return 'Fast preview drum separation via Demucs (htdemucs running on Apple Silicon MLX, ~6 s). Great for quick practice; use Upgrade to HQ for cleaner BS-Roformer separation.';
  }
  return 'Separated drumless backing stems are ready for playback.';
}

export function buildTrackSearchText(track: TrackSummary): string {
  const parts: string[] = [track.trackId, track.title];

  if (track.artist) parts.push(track.artist);
  if (track.album) parts.push(track.album);

  parts.push(track.activeBeatMapStatus);

  if (track.chosenMode) {
    parts.push(track.chosenMode);
    parts.push(track.chosenMode === 'constant-grid' ? 'grid' : 'adaptive');
  }

  if (track.medianBpm !== null) {
    parts.push(String(Math.round(track.medianBpm)));
    parts.push(track.medianBpm.toFixed(1));
  }
  if (track.bpmMin !== null) parts.push(String(track.bpmMin));
  if (track.bpmMax !== null) parts.push(String(track.bpmMax));

  const bpmLabel = formatTrackBpm(track);
  if (bpmLabel) parts.push(bpmLabel);

  parts.push(formatTrackDuration(track.durationSec));

  if (track.flagCount > 0) {
    parts.push(`${track.flagCount} flag`, `${track.flagCount} flags`);
  }

  if (track.stemTier) parts.push(track.stemTier);
  if (track.stemSeparator) parts.push(track.stemSeparator);
  parts.push(formatTrackStemLabel(track));
  if (track.stemTier === 'quality' || track.stemSeparator === 'bs-roformer-sw') {
    parts.push('high quality');
  }
  if (track.hasDrumsStem) {
    parts.push('drums');
  }

  if (track.plexSource) {
    parts.push('plex');
    parts.push(track.plexSource.audioCodec);
    parts.push(track.plexSource.container);
    parts.push(track.plexSource.ratingKey);
    if (track.plexSource.guid) parts.push(track.plexSource.guid);
    parts.push(track.plexSource.serverMachineId);
  } else {
    parts.push('local');
  }

  if (track.localSourcePath) {
    parts.push(track.localSourcePath);
  }

  if (track.plexSource && !track.hasSourceAudio) {
    parts.push('source cleared');
  }

  if (track.updatedAt) parts.push(track.updatedAt);

  return parts.join(' ').toLowerCase();
}

export function filterTracks(
  tracks: readonly TrackSummary[],
  query: string,
): readonly TrackSummary[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return tracks;

  return tracks.filter((track) => {
    const haystack = buildTrackSearchText(track);
    return tokens.every((token) => haystack.includes(token));
  });
}

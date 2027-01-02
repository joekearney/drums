import { describe, expect, it } from 'vitest';
import type { TrackSummary } from '../platform';
import {
  filterTracks,
  formatTrackBpm,
  formatTrackBpmTooltip,
  formatTrackDuration,
  formatTrackStemLabel,
  formatTrackStemTooltip,
} from './trackLibraryHelpers';

function makeTrack(overrides: Partial<TrackSummary> = {}): TrackSummary {
  return {
    trackId: 'trk-0000000000000001',
    title: 'Rosanna',
    artist: 'Toto',
    album: 'Toto IV',
    durationSec: 331,
    activeBeatMapRevision: 2,
    activeBeatMapStatus: 'approved',
    medianBpm: 134.2,
    bpmMin: 134.0,
    bpmMax: 134.5,
    chosenMode: 'constant-grid',
    flagCount: 0,
    hasNoDrumsStem: true,
    hasDrumsStem: true,
    hasSourceAudio: true,
    sourceManagedByApp: false,
    plexSource: null,
    stemTier: 'preview',
    stemSeparator: 'demucs-mlx-htdemucs',
    updatedAt: '2027-01-01T12:00:00.000Z',
    ...overrides,
  };
}

describe('trackLibraryHelpers', () => {
  it('formats track duration as m:ss', () => {
    expect(formatTrackDuration(0)).toBe('0:00');
    expect(formatTrackDuration(-5)).toBe('0:00');
    expect(formatTrackDuration(Number.NaN)).toBe('0:00');
    expect(formatTrackDuration(225)).toBe('3:45');
    expect(formatTrackDuration(61.4)).toBe('1:01');
  });

  it('formats BPM summary as whole numbers with ~median for adaptive tempo', () => {
    expect(formatTrackBpm(makeTrack({ medianBpm: null }))).toBeNull();
    expect(formatTrackBpm(makeTrack())).toBe('134 BPM · grid');
    expect(formatTrackBpmTooltip(makeTrack())).toBeUndefined();

    const adaptiveWide = makeTrack({
      medianBpm: 120.4,
      bpmMin: 116.2,
      bpmMax: 126.8,
      chosenMode: 'adaptive-tempo',
    });
    expect(formatTrackBpm(adaptiveWide)).toBe('~120 BPM · adaptive');
    expect(formatTrackBpmTooltip(adaptiveWide)).toBe(
      'Adaptive tempo · 116–127 BPM range (median 120 BPM)',
    );

    const adaptiveTight = makeTrack({
      medianBpm: 98.2,
      bpmMin: 98.0,
      bpmMax: 98.6,
      chosenMode: 'adaptive-tempo',
    });
    expect(formatTrackBpm(adaptiveTight)).toBe('~98 BPM · adaptive');
    expect(formatTrackBpmTooltip(adaptiveTight)).toBeUndefined();
  });

  it('formats stem labels and explanatory tooltips across tiers and separators', () => {
    const needsSep = makeTrack({ hasNoDrumsStem: false });
    expect(formatTrackStemLabel(needsSep)).toBe('Needs separation');
    expect(formatTrackStemTooltip(needsSep)).toContain('not been separated yet');

    const hq = makeTrack({ stemTier: 'quality', stemSeparator: 'bs-roformer-sw' });
    expect(formatTrackStemLabel(hq)).toBe('BS-Roformer HQ');
    expect(formatTrackStemTooltip(hq)).toContain('BS-Roformer-SW');

    const pytorch = makeTrack({ stemTier: 'preview', stemSeparator: 'htdemucs-pytorch' });
    expect(formatTrackStemLabel(pytorch)).toBe('Demucs PyTorch');
    expect(formatTrackStemTooltip(pytorch)).toContain('PyTorch');

    const mlx = makeTrack({ stemTier: 'preview', stemSeparator: 'demucs-mlx-htdemucs' });
    expect(formatTrackStemLabel(mlx)).toBe('Demucs MLX');
    expect(formatTrackStemTooltip(mlx)).toContain('Apple Silicon MLX');
    expect(formatTrackStemTooltip(mlx)).toContain('Upgrade to HQ');

    expect(
      formatTrackStemLabel(makeTrack({ stemTier: null, stemSeparator: null, hasDrumsStem: true })),
    ).toBe('No Drums + Drums');
    expect(
      formatTrackStemLabel(makeTrack({ stemTier: null, stemSeparator: null, hasDrumsStem: false })),
    ).toBe('No Drums');
  });

  it('filters tracks across every field with multi-token AND matching', () => {
    const localApproved = makeTrack({
      trackId: 'trk-local-1',
      title: 'Rosanna',
      artist: 'Toto',
      album: 'Toto IV',
      durationSec: 225,
      activeBeatMapStatus: 'approved',
      medianBpm: 120.4,
      bpmMin: 120,
      bpmMax: 120.5,
      chosenMode: 'constant-grid',
      flagCount: 0,
      stemTier: 'preview',
      stemSeparator: 'demucs-mlx-htdemucs',
      localSourcePath: '/Users/joe/Music/Toto/Rosanna.flac',
      plexSource: null,
    });
    const plexHq = makeTrack({
      trackId: 'trk-plex-2',
      title: 'Fifty Ways to Leave Your Lover',
      artist: 'Paul Simon',
      album: 'Still Crazy After All These Years',
      durationSec: 217,
      activeBeatMapStatus: 'draft',
      medianBpm: 99.8,
      bpmMin: 96,
      bpmMax: 103,
      chosenMode: 'adaptive-tempo',
      flagCount: 2,
      hasNoDrumsStem: true,
      hasSourceAudio: false,
      sourceManagedByApp: true,
      stemTier: 'quality',
      stemSeparator: 'bs-roformer-sw',
      plexSource: {
        serverMachineId: 'srv-main',
        ratingKey: '88421',
        guid: 'plex://track/abc123',
        partId: 'part-1',
        audioCodec: 'flac',
        container: 'flac',
        importedAt: '2027-01-01T10:00:00.000Z',
      },
    });
    const needsSep = makeTrack({
      trackId: 'trk-local-3',
      title: 'Fool in the Rain',
      artist: 'Led Zeppelin',
      album: 'In Through the Out Door',
      hasNoDrumsStem: false,
      hasDrumsStem: false,
      stemTier: null,
      stemSeparator: null,
      activeBeatMapStatus: 'draft',
    });

    const all = [localApproved, plexHq, needsSep];

    expect(filterTracks(all, '')).toBe(all);
    expect(filterTracks(all, '   ')).toBe(all);
    expect(filterTracks(all, 'rosanna')).toEqual([localApproved]);
    expect(filterTracks(all, 'toto iv')).toEqual([localApproved]);
    expect(filterTracks(all, '/users/joe/music/toto')).toEqual([localApproved]);
    expect(filterTracks(all, 'trk-plex-2')).toEqual([plexHq]);
    expect(filterTracks(all, 'approved')).toEqual([localApproved]);
    expect(filterTracks(all, 'draft')).toEqual([plexHq, needsSep]);
    expect(filterTracks(all, '120')).toEqual([localApproved]);
    expect(filterTracks(all, 'grid')).toEqual([localApproved, needsSep]);
    expect(filterTracks(all, 'adaptive')).toEqual([plexHq]);
    expect(filterTracks(all, '3:45')).toEqual([localApproved]);
    expect(filterTracks(all, '2 flags')).toEqual([plexHq]);
    expect(filterTracks(all, 'roformer')).toEqual([plexHq]);
    expect(filterTracks(all, 'high quality')).toEqual([plexHq]);
    expect(filterTracks(all, 'demucs')).toEqual([localApproved]);
    expect(filterTracks(all, 'needs separation')).toEqual([needsSep]);
    expect(filterTracks(all, 'plex')).toEqual([plexHq]);
    expect(filterTracks(all, 'local')).toEqual([localApproved, needsSep]);
    expect(filterTracks(all, 'flac')).toEqual([localApproved, plexHq]);
    expect(filterTracks(all, 'plex flac')).toEqual([plexHq]);
    expect(filterTracks(all, 'source cleared')).toEqual([plexHq]);
    expect(filterTracks(all, '88421')).toEqual([plexHq]);
    expect(filterTracks(all, 'plex://track/abc123')).toEqual([plexHq]);
    expect(filterTracks(all, 'plex draft 120')).toEqual([]);
    expect(filterTracks(all, 'plex draft 100')).toEqual([plexHq]);
    expect(filterTracks(all, 'plex draft 99.8')).toEqual([plexHq]);
    expect(filterTracks(all, 'nonexistent-query')).toEqual([]);
  });
});

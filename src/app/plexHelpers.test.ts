import { describe, expect, it } from 'vitest';
import type { ExtractionJobEvent, PlexTrackItem, TrackSummary } from '../platform';
import {
  buildPlexWebAlbumUrl,
  findPreparedTrackForPlexItem,
  formatConnectionKindLabel,
  formatConnectionOrigin,
  formatFileSizeMb,
  formatPlexAudioBadge,
  getPlexImportJobForRatingKey,
  isPlexConnected,
  normalizeMetadataKey,
} from './plexHelpers';

function makePlexTrack(overrides?: Partial<PlexTrackItem>): PlexTrackItem {
  return {
    ratingKey: '9521',
    guid: 'plex://track/abc123',
    title: 'It’s Only Love',
    artist: 'Bryan Adams with Tina Turner',
    album: 'Anthology',
    trackNumber: 1,
    durationSec: 195.5,
    audioCodec: 'flac',
    container: 'flac',
    samplingRate: 44100,
    bitrate: 920,
    audioChannels: 2,
    fileSizeBytes: 26_760_372,
    thumbPath: null,
    eligible: true,
    ineligibleReason: null,
    ...overrides,
  };
}

function makeSummary(overrides?: Partial<TrackSummary>): TrackSummary {
  return {
    trackId: 'trk-0123456789abcdef',
    title: "It's Only Love",
    artist: 'Bryan Adams with Tina Turner',
    album: 'Anthology',
    durationSec: 195.0,
    activeBeatMapRevision: 1,
    activeBeatMapStatus: 'draft',
    medianBpm: 120,
    bpmMin: 120,
    bpmMax: 120,
    chosenMode: 'constant-grid',
    flagCount: 0,
    hasNoDrumsStem: true,
    hasDrumsStem: false,
    hasSourceAudio: true,
    sourceManagedByApp: true,
    plexSource: null,
    ...overrides,
  };
}

describe('plexHelpers', () => {
  it('normalizes smart quotes and punctuation for fallback matching', () => {
    expect(normalizeMetadataKey('  It’s Only Love!  ')).toBe('it s only love');
    expect(normalizeMetadataKey("It's Only Love")).toBe('it s only love');
  });

  it('matches priority 1 by (serverMachineId, ratingKey) and rejects mismatched server', () => {
    const plex = makePlexTrack();
    const sameServer = makeSummary({
      title: 'Different Local Title',
      plexSource: {
        serverMachineId: 'srv-1',
        ratingKey: '9521',
        partId: '1',
        audioCodec: 'flac',
        container: 'flac',
        importedAt: '2027-01-02T00:00:00Z',
      },
    });
    const otherServer = makeSummary({
      trackId: 'trk-other',
      title: 'Other Title',
      artist: 'Other Artist',
      plexSource: {
        serverMachineId: 'srv-2',
        ratingKey: '9521',
        partId: '1',
        audioCodec: 'flac',
        container: 'flac',
        importedAt: '2027-01-02T00:00:00Z',
      },
    });

    expect(findPreparedTrackForPlexItem(plex, [otherServer, sameServer], 'srv-1')?.trackId).toBe(
      sameServer.trackId,
    );
    expect(findPreparedTrackForPlexItem(plex, [otherServer], 'srv-1')).toBeNull();
  });

  it('matches priority 2 by guid when ratingKey changed', () => {
    const plex = makePlexTrack({ ratingKey: '99999', guid: 'plex://track/stable-guid' });
    const summary = makeSummary({
      title: 'Renamed Track',
      artist: 'Renamed Artist',
      plexSource: {
        serverMachineId: 'srv-1',
        ratingKey: '1234',
        guid: 'plex://track/stable-guid',
        partId: '1',
        audioCodec: 'flac',
        container: 'flac',
        importedAt: '2027-01-02T00:00:00Z',
      },
    });
    expect(findPreparedTrackForPlexItem(plex, [summary], 'srv-1')?.trackId).toBe(summary.trackId);
  });

  it('matches priority 3 by normalized artist/album/title and ±1.5s duration', () => {
    const plex = makePlexTrack();
    const match = makeSummary({ durationSec: 196.9 });
    const tooFar = makeSummary({ trackId: 'trk-far', durationSec: 198.0 });
    const wrongTitle = makeSummary({ trackId: 'trk-wrong', title: 'Something Else' });

    expect(findPreparedTrackForPlexItem(plex, [tooFar, wrongTitle, match], 'srv-1')?.trackId).toBe(
      match.trackId,
    );
    expect(findPreparedTrackForPlexItem(plex, [tooFar, wrongTitle], 'srv-1')).toBeNull();
  });

  it('prioritizes running plex-<ratingKey> download job over trackId job', () => {
    const dlJob: ExtractionJobEvent = {
      jobId: 'j1',
      trackId: 'plex-9521',
      stage: 'download-source',
      status: 'running',
      progress01: 0.4,
      message: 'Downloading…',
    };
    const sepJob: ExtractionJobEvent = {
      jobId: 'j2',
      trackId: 'trk-0123456789abcdef',
      stage: 'separate-stems',
      status: 'running',
      progress01: 0.7,
      message: 'Separating…',
    };
    const prepared = makeSummary();

    expect(
      getPlexImportJobForRatingKey('9521', prepared, {
        'plex-9521': dlJob,
        [prepared.trackId]: sepJob,
      })?.stage,
    ).toBe('download-source');

    expect(
      getPlexImportJobForRatingKey('9521', prepared, {
        'plex-9521': { ...dlJob, status: 'complete' },
        [prepared.trackId]: sepJob,
      })?.stage,
    ).toBe('separate-stems');
  });

  it('formats audio badges, file sizes, and connection labels', () => {
    expect(formatPlexAudioBadge(makePlexTrack())).toBe('FLAC · 44.1 kHz · 920 kbps');
    expect(
      formatPlexAudioBadge(makePlexTrack({ audioCodec: 'mp3', samplingRate: null, bitrate: 320 })),
    ).toBe('MP3 · 320 kbps');
    expect(
      formatPlexAudioBadge(makePlexTrack({ audioCodec: null, samplingRate: null, bitrate: null })),
    ).toBe('Audio');

    expect(formatFileSizeMb(26_760_372)).toBe('25.5 MB');
    expect(formatFileSizeMb(1024)).toBe('< 0.1 MB');
    expect(formatFileSizeMb(null)).toBeNull();

    expect(formatConnectionKindLabel('custom')).toBe('Custom / Tailscale');
    expect(formatConnectionKindLabel('local')).toBe('Local LAN');
    expect(formatConnectionKindLabel('remote')).toBe('Remote Direct');
    expect(formatConnectionKindLabel('relay')).toBe('Plex Relay (throttled)');
    expect(formatConnectionKindLabel(null)).toBe('Disconnected');

    expect(
      isPlexConnected({
        authStatus: 'signed-in',
        accountName: 'joe',
        selectedServerId: 'srv-1',
        selectedServerName: 'Home',
        selectedLibraryId: '10',
        customServerUrl: null,
        activeBaseUrl: 'http://gen10:32400',
        connectionKind: 'custom',
        allowRelay: false,
        relayApprovalRequired: false,
        lastError: null,
      }),
    ).toBe(true);
    expect(isPlexConnected(null)).toBe(false);
  });

  it('describes active connection origin clearly', () => {
    const base = {
      authStatus: 'signed-in' as const,
      accountName: 'joe',
      selectedServerId: 'srv-1',
      selectedServerName: 'Home',
      selectedLibraryId: '10',
      customServerUrl: null,
      activeBaseUrl: 'https://10-0-2-146.hash.plex.direct:32400',
      connectionKind: 'local' as const,
      allowRelay: false,
      relayApprovalRequired: false,
      lastError: null,
    };

    expect(formatConnectionOrigin(null)).toBeNull();
    expect(formatConnectionOrigin({ ...base, activeBaseUrl: null })).toBeNull();
    expect(formatConnectionOrigin(base)).toBe(
      'Auto-discovered from your Plex account (plex.tv) — local address',
    );
    expect(
      formatConnectionOrigin({
        ...base,
        activeBaseUrl: 'http://10.0.2.146:32400',
      }),
    ).toBe('Auto-discovered from your Plex account (plex.tv) — direct local HTTP fallback');
    expect(
      formatConnectionOrigin({
        ...base,
        connectionKind: 'remote',
        activeBaseUrl: 'https://plex.example.com',
      }),
    ).toBe('Auto-discovered from your Plex account (plex.tv) — server advertised address');
    expect(
      formatConnectionOrigin({
        ...base,
        connectionKind: 'relay',
        activeBaseUrl: 'https://relay.plex.tv',
      }),
    ).toBe('Auto-discovered from your Plex account (plex.tv) — Plex Relay (approved)');
    expect(
      formatConnectionOrigin({
        ...base,
        connectionKind: 'custom',
        activeBaseUrl: 'http://gen10:32400',
        customServerUrl: 'http://gen10:32400',
      }),
    ).toBe('Your custom Server URL override');
    expect(
      formatConnectionOrigin({
        ...base,
        accountName: null,
        connectionKind: 'custom',
        activeBaseUrl: 'http://gen10:32400',
        customServerUrl: 'http://gen10:32400',
      }),
    ).toBe('Your configured Server URL');
  });

  it('builds Plex Web album URLs preferring parentRatingKey and encoding path components', () => {
    const baseSource = {
      serverMachineId: 'srv/1',
      ratingKey: '42',
      partId: '99',
      audioCodec: 'flac',
      container: 'flac',
      importedAt: '2027-01-02T00:00:00Z',
    };

    expect(buildPlexWebAlbumUrl({ ...baseSource, parentRatingKey: '777' })).toBe(
      'https://app.plex.tv/desktop/#!/server/srv%2F1/details?key=%2Flibrary%2Fmetadata%2F777',
    );
    expect(buildPlexWebAlbumUrl(baseSource)).toBe(
      'https://app.plex.tv/desktop/#!/server/srv%2F1/details?key=%2Flibrary%2Fmetadata%2F42',
    );
    expect(
      buildPlexWebAlbumUrl(
        { ...baseSource, serverMachineId: 'srv-1', parentRatingKey: '777' },
        {
          authStatus: 'signed-in',
          accountName: null,
          selectedServerId: 'srv-1',
          selectedServerName: 'Home',
          selectedLibraryId: '10',
          customServerUrl: 'http://gen10:32400',
          activeBaseUrl: 'http://gen10:32400/',
          connectionKind: 'custom',
          allowRelay: false,
          relayApprovalRequired: false,
          lastError: null,
        },
      ),
    ).toBe(
      'http://gen10:32400/web/index.html#!/server/srv-1/details?key=%2Flibrary%2Fmetadata%2F777',
    );
  });
});

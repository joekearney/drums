import type {
  PlexAlbumItem,
  PlexCatalogService,
  PlexConnectionState,
  PlexLibrarySection,
  PlexPagedArtists,
  PlexPinAuthChallenge,
  PlexSearchResults,
  PlexServerSummary,
  PlexTrackItem,
  TrackManifest,
} from './types';

const DESKTOP_ONLY_ERROR = 'Plex integration requires the macOS desktop app.';

const SIGNED_OUT_STATE: PlexConnectionState = {
  authStatus: 'signed-out',
  accountName: null,
  selectedServerId: null,
  selectedServerName: null,
  selectedLibraryId: null,
  customServerUrl: null,
  activeBaseUrl: null,
  connectionKind: null,
  allowRelay: false,
  relayApprovalRequired: false,
  lastError: null,
};

/**
 * Non-connected browser stub for Phase B1 (Direct Desktop → Plex only).
 */
export class WebPlexCatalog implements PlexCatalogService {
  readonly supported = false;

  async getConnectionState(): Promise<PlexConnectionState> {
    return SIGNED_OUT_STATE;
  }

  async startPinAuth(): Promise<PlexPinAuthChallenge> {
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async pollPinAuth(_pinId: number): Promise<PlexConnectionState> {
    void _pinId;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async connectManual(_serverUrl: string, _token: string): Promise<PlexConnectionState> {
    void _serverUrl;
    void _token;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async disconnect(): Promise<void> {}

  async listServers(): Promise<readonly PlexServerSummary[]> {
    return [];
  }

  async selectServer(_serverId: string): Promise<PlexConnectionState> {
    void _serverId;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async setCustomServerUrl(_url: string | null): Promise<PlexConnectionState> {
    void _url;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async setAllowRelay(_allow: boolean): Promise<PlexConnectionState> {
    void _allow;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async listMusicLibraries(): Promise<readonly PlexLibrarySection[]> {
    return [];
  }

  async selectLibrary(_sectionId: string): Promise<PlexConnectionState> {
    void _sectionId;
    throw new Error(DESKTOP_ONLY_ERROR);
  }

  async search(_query: string): Promise<PlexSearchResults> {
    void _query;
    return { artists: [], albums: [], tracks: [] };
  }

  async listArtists(opts?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly filter?: string;
  }): Promise<PlexPagedArtists> {
    return { items: [], totalSize: 0, offset: opts?.offset ?? 0 };
  }

  async listArtistAlbums(_artistRatingKey: string): Promise<readonly PlexAlbumItem[]> {
    void _artistRatingKey;
    return [];
  }

  async listAlbumTracks(_albumRatingKey: string): Promise<readonly PlexTrackItem[]> {
    void _albumRatingKey;
    return [];
  }

  async importTrack(_ratingKey: string): Promise<TrackManifest> {
    void _ratingKey;
    throw new Error(DESKTOP_ONLY_ERROR);
  }
}

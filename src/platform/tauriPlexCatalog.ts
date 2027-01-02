import type { TauriIpcClient } from './tauriIpc';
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

export class TauriPlexCatalog implements PlexCatalogService {
  readonly supported = true;

  private readonly ipc: TauriIpcClient;

  constructor(ipc: TauriIpcClient) {
    this.ipc = ipc;
  }

  async getConnectionState(): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_get_connection_state');
  }

  async startPinAuth(): Promise<PlexPinAuthChallenge> {
    return this.ipc.invoke<PlexPinAuthChallenge>('plex_auth_start');
  }

  async pollPinAuth(pinId: number): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_auth_poll', { pinId });
  }

  async connectManual(serverUrl: string, token: string): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_connect_manual', { serverUrl, token });
  }

  async disconnect(): Promise<void> {
    await this.ipc.invoke('plex_disconnect');
  }

  async listServers(): Promise<readonly PlexServerSummary[]> {
    const rows = await this.ipc.invoke<readonly PlexServerSummary[]>('plex_list_servers');
    return Array.isArray(rows) ? rows : [];
  }

  async selectServer(serverId: string): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_select_server', { serverId });
  }

  async setCustomServerUrl(url: string | null): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_set_custom_server_url', { url });
  }

  async setAllowRelay(allow: boolean): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_set_allow_relay', { allow });
  }

  async listMusicLibraries(): Promise<readonly PlexLibrarySection[]> {
    const rows = await this.ipc.invoke<readonly PlexLibrarySection[]>('plex_list_music_libraries');
    return Array.isArray(rows) ? rows : [];
  }

  async selectLibrary(sectionId: string): Promise<PlexConnectionState> {
    return this.ipc.invoke<PlexConnectionState>('plex_select_library', { sectionId });
  }

  async search(query: string): Promise<PlexSearchResults> {
    const res = await this.ipc.invoke<PlexSearchResults>('plex_search', { query });
    return {
      artists: Array.isArray(res?.artists) ? res.artists : [],
      albums: Array.isArray(res?.albums) ? res.albums : [],
      tracks: Array.isArray(res?.tracks) ? res.tracks : [],
    };
  }

  async listArtists(opts?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly filter?: string;
  }): Promise<PlexPagedArtists> {
    const res = await this.ipc.invoke<PlexPagedArtists>('plex_list_artists', {
      offset: opts?.offset ?? 0,
      limit: opts?.limit ?? 50,
      filter: opts?.filter ?? null,
    });
    return {
      items: Array.isArray(res?.items) ? res.items : [],
      totalSize: typeof res?.totalSize === 'number' ? res.totalSize : 0,
      offset: typeof res?.offset === 'number' ? res.offset : 0,
    };
  }

  async listArtistAlbums(artistRatingKey: string): Promise<readonly PlexAlbumItem[]> {
    const rows = await this.ipc.invoke<readonly PlexAlbumItem[]>('plex_list_artist_albums', {
      artistRatingKey,
    });
    return Array.isArray(rows) ? rows : [];
  }

  async listAlbumTracks(albumRatingKey: string): Promise<readonly PlexTrackItem[]> {
    const rows = await this.ipc.invoke<readonly PlexTrackItem[]>('plex_list_album_tracks', {
      albumRatingKey,
    });
    return Array.isArray(rows) ? rows : [];
  }

  async importTrack(ratingKey: string): Promise<TrackManifest> {
    return this.ipc.invoke<TrackManifest>('plex_import_track', { ratingKey });
  }

  async getThumbDataUrl(thumbPath: string): Promise<string | null> {
    const res = await this.ipc.invoke<string | null>('plex_get_thumb_data_url', { thumbPath });
    return res ?? null;
  }

  async openAlbumInWeb(opts: {
    readonly trackId?: string;
    readonly serverMachineId: string;
    readonly ratingKey: string;
    readonly parentRatingKey?: string | null;
  }): Promise<string> {
    return this.ipc.invoke<string>('plex_open_album_web', {
      trackId: opts.trackId ?? null,
      serverMachineId: opts.serverMachineId,
      ratingKey: opts.ratingKey,
      parentRatingKey: opts.parentRatingKey ?? null,
    });
  }
}

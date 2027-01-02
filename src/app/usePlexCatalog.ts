import { useCallback, useEffect, useRef, useState } from 'react';
import {
  usePlatform,
  type PlexAlbumItem,
  type PlexArtistItem,
  type PlexConnectionKind,
  type PlexConnectionState,
  type PlexLibrarySection,
  type PlexPagedArtists,
  type PlexPinAuthChallenge,
  type PlexSearchResults,
  type PlexServerSummary,
  type PlexSourceProvenance,
  type PlexTrackItem,
  type TrackManifest,
} from '../platform';
import {
  buildPlexWebAlbumUrl,
  findPreparedTrackForPlexItem,
  formatConnectionKindLabel,
  formatConnectionOrigin,
  formatFileSizeMb,
  formatPlexAudioBadge,
  getPlexImportJobForRatingKey,
  isPlexConnected,
} from './plexHelpers';

export type {
  PlexAlbumItem,
  PlexArtistItem,
  PlexConnectionKind,
  PlexConnectionState,
  PlexLibrarySection,
  PlexPagedArtists,
  PlexPinAuthChallenge,
  PlexSearchResults,
  PlexServerSummary,
  PlexSourceProvenance,
  PlexTrackItem,
};

export {
  buildPlexWebAlbumUrl,
  findPreparedTrackForPlexItem,
  formatConnectionKindLabel,
  formatConnectionOrigin,
  formatFileSizeMb,
  formatPlexAudioBadge,
  getPlexImportJobForRatingKey,
  isPlexConnected,
};

export type PlexBrowseLevel = 'artists' | 'albums' | 'tracks';

export interface UsePlexCatalogOptions {
  readonly enabled?: boolean;
  readonly onTrackImported?: (manifest: TrackManifest) => Promise<void> | void;
}

export interface PlexCatalogControllerState {
  readonly supported: boolean;
  readonly connectionState: PlexConnectionState | null;
  readonly isLoadingConnection: boolean;
  readonly isConnecting: boolean;
  readonly pinChallenge: PlexPinAuthChallenge | null;
  readonly servers: readonly PlexServerSummary[];
  readonly libraries: readonly PlexLibrarySection[];
  readonly error: string | null;
  readonly clearError: () => void;
  readonly refreshConnection: () => Promise<void>;
  readonly startPinAuth: () => Promise<void>;
  readonly cancelPinAuth: () => void;
  readonly connectManual: (serverUrl: string, token: string) => Promise<boolean>;
  readonly disconnect: () => Promise<void>;
  readonly selectServer: (serverId: string) => Promise<void>;
  readonly setCustomServerUrl: (url: string | null) => Promise<void>;
  readonly setAllowRelay: (allow: boolean) => Promise<void>;
  readonly selectLibrary: (sectionId: string) => Promise<void>;

  readonly searchQuery: string;
  readonly setSearchQuery: (q: string) => void;
  readonly searchResults: PlexSearchResults | null;
  readonly isSearching: boolean;

  readonly browseLevel: PlexBrowseLevel;
  readonly artistsPage: PlexPagedArtists;
  readonly artistFilter: string;
  readonly setArtistFilter: (f: string) => void;
  readonly isLoadingArtists: boolean;
  readonly loadMoreArtists: () => Promise<void>;
  readonly selectedArtist: PlexArtistItem | null;
  readonly artistAlbums: readonly PlexAlbumItem[];
  readonly isLoadingAlbums: boolean;
  readonly openArtist: (artist: PlexArtistItem) => Promise<void>;
  readonly selectedAlbum: PlexAlbumItem | null;
  readonly albumTracks: readonly PlexTrackItem[];
  readonly isLoadingTracks: boolean;
  readonly openAlbum: (album: PlexAlbumItem) => Promise<void>;
  readonly backToArtists: () => void;
  readonly backToAlbums: () => void;

  readonly importingRatingKeys: ReadonlySet<string>;
  readonly importTrack: (ratingKey: string) => Promise<TrackManifest | null>;
  readonly openAlbumInWeb: (source: PlexSourceProvenance, trackId?: string) => Promise<void>;
}

const EMPTY_ARTISTS_PAGE: PlexPagedArtists = { items: [], totalSize: 0, offset: 0 };
const PIN_POLL_INTERVAL_MS = 2000;
const PIN_POLL_MAX_ATTEMPTS = 90;
const SEARCH_DEBOUNCE_MS = 300;
const ARTIST_FILTER_DEBOUNCE_MS = 250;
const ARTISTS_PAGE_SIZE = 50;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function usePlexCatalog(options?: UsePlexCatalogOptions): PlexCatalogControllerState {
  const { plexCatalog } = usePlatform();
  const enabled = options?.enabled ?? false;
  const onTrackImported = options?.onTrackImported;

  const [connectionState, setConnectionState] = useState<PlexConnectionState | null>(null);
  const [isLoadingConnection, setIsLoadingConnection] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [pinChallenge, setPinChallenge] = useState<PlexPinAuthChallenge | null>(null);
  const [servers, setServers] = useState<readonly PlexServerSummary[]>([]);
  const [libraries, setLibraries] = useState<readonly PlexLibrarySection[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PlexSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  const [browseLevel, setBrowseLevel] = useState<PlexBrowseLevel>('artists');
  const [artistsPage, setArtistsPage] = useState<PlexPagedArtists>(EMPTY_ARTISTS_PAGE);
  const [artistFilter, setArtistFilter] = useState('');
  const [debouncedArtistFilter, setDebouncedArtistFilter] = useState('');
  const [isLoadingArtists, setIsLoadingArtists] = useState(false);
  const [selectedArtist, setSelectedArtist] = useState<PlexArtistItem | null>(null);
  const [artistAlbums, setArtistAlbums] = useState<readonly PlexAlbumItem[]>([]);
  const [isLoadingAlbums, setIsLoadingAlbums] = useState(false);
  const [selectedAlbum, setSelectedAlbum] = useState<PlexAlbumItem | null>(null);
  const [albumTracks, setAlbumTracks] = useState<readonly PlexTrackItem[]>([]);
  const [isLoadingTracks, setIsLoadingTracks] = useState(false);

  const [importingRatingKeys, setImportingRatingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollGenRef = useRef(0);
  const searchSeqRef = useRef(0);
  const artistsSeqRef = useRef(0);
  const albumsSeqRef = useRef(0);
  const tracksSeqRef = useRef(0);
  const didBootRef = useRef(false);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const resetBrowseAndSearch = useCallback(() => {
    searchSeqRef.current += 1;
    artistsSeqRef.current += 1;
    albumsSeqRef.current += 1;
    tracksSeqRef.current += 1;
    setSearchQuery('');
    setSearchResults(null);
    setIsSearching(false);
    setBrowseLevel('artists');
    setArtistsPage(EMPTY_ARTISTS_PAGE);
    setArtistFilter('');
    setDebouncedArtistFilter('');
    setSelectedArtist(null);
    setArtistAlbums([]);
    setSelectedAlbum(null);
    setAlbumTracks([]);
  }, []);

  const loadServersAndLibraries = useCallback(
    async (state: PlexConnectionState) => {
      if (state.authStatus === 'signed-in') {
        try {
          const srvs = await plexCatalog.listServers();
          setServers(srvs);
        } catch {
          setServers([]);
        }
      } else {
        setServers([]);
      }

      if (isPlexConnected(state)) {
        try {
          const libs = await plexCatalog.listMusicLibraries();
          setLibraries(libs);
        } catch (err) {
          setLibraries([]);
          setError(errorMessage(err));
        }
      } else {
        setLibraries([]);
      }
    },
    [plexCatalog],
  );

  const refreshConnection = useCallback(async () => {
    if (!plexCatalog.supported) {
      return;
    }
    setIsLoadingConnection(true);
    setError(null);
    try {
      const state = await plexCatalog.getConnectionState();
      setConnectionState(state);
      await loadServersAndLibraries(state);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setIsLoadingConnection(false);
    }
  }, [loadServersAndLibraries, plexCatalog]);

  // Lazy initial boot: do zero network calls until `/tracks` is actually opened.
  useEffect(() => {
    if (!plexCatalog.supported || !enabled || didBootRef.current) {
      return;
    }
    didBootRef.current = true;
    void refreshConnection();
  }, [enabled, plexCatalog.supported, refreshConnection]);

  // Cleanup PIN poll timer on unmount.
  useEffect(() => {
    return () => {
      pollGenRef.current += 1;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const cancelPinAuth = useCallback(() => {
    pollGenRef.current += 1;
    clearPollTimer();
    setPinChallenge(null);
  }, [clearPollTimer]);

  const startPinAuth = useCallback(async () => {
    if (!plexCatalog.supported) {
      return;
    }
    cancelPinAuth();
    setError(null);
    const myGen = pollGenRef.current;

    try {
      const challenge = await plexCatalog.startPinAuth();
      if (pollGenRef.current !== myGen) {
        return;
      }
      setPinChallenge(challenge);

      let attempts = 0;
      const tick = async () => {
        if (pollGenRef.current !== myGen) {
          return;
        }
        attempts += 1;
        if (attempts > PIN_POLL_MAX_ATTEMPTS) {
          setPinChallenge(null);
          setError('Plex sign-in timed out. Please try again.');
          return;
        }
        try {
          const nextState = await plexCatalog.pollPinAuth(challenge.pinId);
          if (pollGenRef.current !== myGen) {
            return;
          }
          if (nextState.authStatus === 'signed-in') {
            clearPollTimer();
            setPinChallenge(null);
            setConnectionState(nextState);
            resetBrowseAndSearch();
            await loadServersAndLibraries(nextState);
            return;
          }
        } catch (err) {
          if (pollGenRef.current !== myGen) {
            return;
          }
          clearPollTimer();
          setPinChallenge(null);
          setError(errorMessage(err));
          return;
        }
        if (pollGenRef.current === myGen) {
          pollTimerRef.current = setTimeout(() => {
            void tick();
          }, PIN_POLL_INTERVAL_MS);
        }
      };

      pollTimerRef.current = setTimeout(() => {
        void tick();
      }, PIN_POLL_INTERVAL_MS);
    } catch (err) {
      if (pollGenRef.current === myGen) {
        setError(errorMessage(err));
      }
    }
  }, [cancelPinAuth, clearPollTimer, loadServersAndLibraries, plexCatalog, resetBrowseAndSearch]);

  const connectManual = useCallback(
    async (serverUrl: string, token: string): Promise<boolean> => {
      cancelPinAuth();
      setIsConnecting(true);
      setError(null);
      try {
        const nextState = await plexCatalog.connectManual(serverUrl, token);
        setConnectionState(nextState);
        resetBrowseAndSearch();
        await loadServersAndLibraries(nextState);
        return isPlexConnected(nextState);
      } catch (err) {
        setError(errorMessage(err));
        return false;
      } finally {
        setIsConnecting(false);
      }
    },
    [cancelPinAuth, loadServersAndLibraries, plexCatalog, resetBrowseAndSearch],
  );

  const disconnect = useCallback(async () => {
    cancelPinAuth();
    setError(null);
    try {
      await plexCatalog.disconnect();
      setServers([]);
      setLibraries([]);
      resetBrowseAndSearch();
      setConnectionState({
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
      });
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [cancelPinAuth, plexCatalog, resetBrowseAndSearch]);

  const runConnectionMutation = useCallback(
    async (fn: () => Promise<PlexConnectionState>, resetBrowse: boolean) => {
      setIsConnecting(true);
      setError(null);
      try {
        const nextState = await fn();
        setConnectionState(nextState);
        if (resetBrowse) {
          resetBrowseAndSearch();
        }
        await loadServersAndLibraries(nextState);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setIsConnecting(false);
      }
    },
    [loadServersAndLibraries, resetBrowseAndSearch],
  );

  const selectServer = useCallback(
    (serverId: string) => runConnectionMutation(() => plexCatalog.selectServer(serverId), true),
    [plexCatalog, runConnectionMutation],
  );

  const setCustomServerUrl = useCallback(
    (url: string | null) => runConnectionMutation(() => plexCatalog.setCustomServerUrl(url), false),
    [plexCatalog, runConnectionMutation],
  );

  const setAllowRelay = useCallback(
    (allow: boolean) => runConnectionMutation(() => plexCatalog.setAllowRelay(allow), false),
    [plexCatalog, runConnectionMutation],
  );

  const selectLibrary = useCallback(
    (sectionId: string) => runConnectionMutation(() => plexCatalog.selectLibrary(sectionId), true),
    [plexCatalog, runConnectionMutation],
  );

  // Debounced unified search
  const connected = isPlexConnected(connectionState);
  const selectedLibraryId = connectionState?.selectedLibraryId ?? null;

  useEffect(() => {
    if (!plexCatalog.supported || !connected || !selectedLibraryId) {
      return;
    }
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchSeqRef.current += 1;
      setSearchResults(null);
      setIsSearching(false);
      return;
    }

    const mySeq = ++searchSeqRef.current;
    setIsSearching(true);
    const timer = setTimeout(() => {
      void plexCatalog
        .search(trimmed)
        .then((res) => {
          if (searchSeqRef.current === mySeq) {
            setSearchResults(res);
          }
        })
        .catch((err: unknown) => {
          if (searchSeqRef.current === mySeq) {
            setError(errorMessage(err));
          }
        })
        .finally(() => {
          if (searchSeqRef.current === mySeq) {
            setIsSearching(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [connected, plexCatalog, searchQuery, selectedLibraryId]);

  // Debounce artist filter input
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedArtistFilter(artistFilter.trim());
    }, ARTIST_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [artistFilter]);

  // Auto-load first page of artists when connected and library selected
  useEffect(() => {
    if (!plexCatalog.supported || !enabled || !connected || !selectedLibraryId) {
      return;
    }
    if (browseLevel !== 'artists') {
      return;
    }
    const mySeq = ++artistsSeqRef.current;
    setIsLoadingArtists(true);
    void plexCatalog
      .listArtists({
        offset: 0,
        limit: ARTISTS_PAGE_SIZE,
        ...(debouncedArtistFilter ? { filter: debouncedArtistFilter } : {}),
      })
      .then((page) => {
        if (artistsSeqRef.current === mySeq) {
          setArtistsPage(page);
        }
      })
      .catch((err: unknown) => {
        if (artistsSeqRef.current === mySeq) {
          setError(errorMessage(err));
        }
      })
      .finally(() => {
        if (artistsSeqRef.current === mySeq) {
          setIsLoadingArtists(false);
        }
      });
  }, [browseLevel, connected, debouncedArtistFilter, enabled, plexCatalog, selectedLibraryId]);

  const loadMoreArtists = useCallback(async () => {
    if (!plexCatalog.supported || isLoadingArtists) {
      return;
    }
    const nextOffset = artistsPage.items.length;
    if (nextOffset >= artistsPage.totalSize) {
      return;
    }
    const mySeq = ++artistsSeqRef.current;
    setIsLoadingArtists(true);
    try {
      const page = await plexCatalog.listArtists({
        offset: nextOffset,
        limit: ARTISTS_PAGE_SIZE,
        ...(debouncedArtistFilter ? { filter: debouncedArtistFilter } : {}),
      });
      if (artistsSeqRef.current === mySeq) {
        setArtistsPage((prev) => ({
          items: [...prev.items, ...page.items],
          totalSize: page.totalSize,
          offset: page.offset,
        }));
      }
    } catch (err) {
      if (artistsSeqRef.current === mySeq) {
        setError(errorMessage(err));
      }
    } finally {
      if (artistsSeqRef.current === mySeq) {
        setIsLoadingArtists(false);
      }
    }
  }, [
    artistsPage.items.length,
    artistsPage.totalSize,
    debouncedArtistFilter,
    isLoadingArtists,
    plexCatalog,
  ]);

  const openArtist = useCallback(
    async (artist: PlexArtistItem) => {
      const mySeq = ++albumsSeqRef.current;
      setSearchQuery('');
      setSearchResults(null);
      setSelectedArtist(artist);
      setSelectedAlbum(null);
      setAlbumTracks([]);
      setArtistAlbums([]);
      setBrowseLevel('albums');
      setIsLoadingAlbums(true);
      setError(null);
      try {
        const albums = await plexCatalog.listArtistAlbums(artist.ratingKey);
        if (albumsSeqRef.current === mySeq) {
          setArtistAlbums(albums);
        }
      } catch (err) {
        if (albumsSeqRef.current === mySeq) {
          setError(errorMessage(err));
        }
      } finally {
        if (albumsSeqRef.current === mySeq) {
          setIsLoadingAlbums(false);
        }
      }
    },
    [plexCatalog],
  );

  const openAlbum = useCallback(
    async (album: PlexAlbumItem) => {
      const mySeq = ++tracksSeqRef.current;
      setSearchQuery('');
      setSearchResults(null);
      setSelectedAlbum(album);
      setAlbumTracks([]);
      setBrowseLevel('tracks');
      setIsLoadingTracks(true);
      setError(null);
      try {
        const tracks = await plexCatalog.listAlbumTracks(album.ratingKey);
        if (tracksSeqRef.current === mySeq) {
          setAlbumTracks(tracks);
        }
      } catch (err) {
        if (tracksSeqRef.current === mySeq) {
          setError(errorMessage(err));
        }
      } finally {
        if (tracksSeqRef.current === mySeq) {
          setIsLoadingTracks(false);
        }
      }
    },
    [plexCatalog],
  );

  const backToArtists = useCallback(() => {
    setSelectedArtist(null);
    setSelectedAlbum(null);
    setArtistAlbums([]);
    setAlbumTracks([]);
    setBrowseLevel('artists');
  }, []);

  const backToAlbums = useCallback(() => {
    if (!selectedArtist) {
      backToArtists();
      return;
    }
    setSelectedAlbum(null);
    setAlbumTracks([]);
    setBrowseLevel('albums');
  }, [backToArtists, selectedArtist]);

  const importTrack = useCallback(
    async (ratingKey: string): Promise<TrackManifest | null> => {
      setError(null);
      setImportingRatingKeys((prev) => {
        const next = new Set(prev);
        next.add(ratingKey);
        return next;
      });
      try {
        const manifest = await plexCatalog.importTrack(ratingKey);
        await onTrackImported?.(manifest);
        return manifest;
      } catch (err) {
        setError(errorMessage(err));
        return null;
      } finally {
        setImportingRatingKeys((prev) => {
          const next = new Set(prev);
          next.delete(ratingKey);
          return next;
        });
      }
    },
    [onTrackImported, plexCatalog],
  );

  const openAlbumInWeb = useCallback(
    async (source: PlexSourceProvenance, trackId?: string): Promise<void> => {
      if (plexCatalog.openAlbumInWeb) {
        try {
          await plexCatalog.openAlbumInWeb({
            ...(trackId ? { trackId } : {}),
            serverMachineId: source.serverMachineId,
            ratingKey: source.ratingKey,
            parentRatingKey: source.parentRatingKey ?? null,
          });
        } catch (err) {
          setError(errorMessage(err));
        }
        return;
      }
      const url = buildPlexWebAlbumUrl(source, connectionState);
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    [connectionState, plexCatalog],
  );

  return {
    supported: plexCatalog.supported,
    connectionState,
    isLoadingConnection,
    isConnecting,
    pinChallenge,
    servers,
    libraries,
    error,
    clearError: useCallback(() => setError(null), []),
    refreshConnection,
    startPinAuth,
    cancelPinAuth,
    connectManual,
    disconnect,
    selectServer,
    setCustomServerUrl,
    setAllowRelay,
    selectLibrary,
    searchQuery,
    setSearchQuery,
    searchResults,
    isSearching,
    browseLevel,
    artistsPage,
    artistFilter,
    setArtistFilter,
    isLoadingArtists,
    loadMoreArtists,
    selectedArtist,
    artistAlbums,
    isLoadingAlbums,
    openArtist,
    selectedAlbum,
    albumTracks,
    isLoadingTracks,
    openAlbum,
    backToArtists,
    backToAlbums,
    importingRatingKeys,
    importTrack,
    openAlbumInWeb,
  };
}

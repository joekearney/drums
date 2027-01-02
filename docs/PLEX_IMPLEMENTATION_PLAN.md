# Direct Desktop Plex Integration Implementation Plan

> **Status:** Handoff-Ready Plan (Phase B1 — **Direct macOS Desktop → Plex**, Rust/Tauri only; no Gen10 `DrumsHub`, no browser Plex reads).
> **Design Reference:** See [docs/DRUMLESS_AND_BEATMAP.md](DRUMLESS_AND_BEATMAP.md) for overall stem extraction, `BeatMapV1`, and deferred Phase B2 (`DrumsHub`/tablet) architecture; [docs/DRUMLESS_IMPLEMENTATION_PLAN.md](DRUMLESS_IMPLEMENTATION_PLAN.md) for Phase A (`I1`–`I6`); and [docs/STANDALONE_DESKTOP.md](STANDALONE_DESKTOP.md) for the Tauri v2 / `crates/drums-engine/` desktop architecture.
> **Baseline:** Phase A (`I1`–`I6`) landed at `b1b3de0` (`src-tauri/src/track_library.rs`, `TrackLibraryService`, `/tracks`, `/tracks/:trackId/click`, and `tools/drums-extract/` are all implemented).

---

## 1. Goal, Scope & Locked Decisions

This plan adds **read-only Plex music browsing, search, and raw audio import** directly to the macOS Tauri desktop app (`src-tauri/src/plex.rs`), feeding downloaded tracks straight into the existing Phase A extraction pipeline (`extract-beatmap` → background `demucs-mlx` `preview` separation → local bundle under `~/Library/Application Support/Drums/tracks/<trackId>/`).

Every decision below is **confirmed and locked** for Phase B1:

| Decision Area        | Locked Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Topology**         | **Direct macOS Desktop → Plex Media Server (PMS)** via Rust `reqwest` inside `src-tauri/src/plex.rs`. No Gen10 `DrumsHub` server deployment required. Keep behind `PlexCatalogService` in `src/platform/types.ts` so a future `DrumsHub` proxy can back it cleanly.                                                                                                                                                                                          |
| **Platform scope**   | **Rust/Tauri macOS desktop app only.** Browser web builds (`drums.joekearney.ch`) do **not** read from Plex (`WebPlexCatalog` returns `supported: false` no-op stub). Zero CORS, PNA, or mixed-content friction.                                                                                                                                                                                                                                             |
| **Primary auth**     | **Plex PIN OAuth** (`POST https://plex.tv/api/v2/pins?strong=true` → open `https://app.plex.tv/auth#?clientID=...&code=...&context[device][product]=...` in system browser → poll `GET https://plex.tv/api/v2/pins/{id}`). Works with 2FA & SSO, never handles raw passwords.                                                                                                                                                                                |
| **Fallback auth**    | **Manual Server URL + `X-Plex-Token`** for offline LAN, Tailscale, or reverse-proxied PMS setups without contacting `plex.tv`.                                                                                                                                                                                                                                                                                                                               |
| **Account scope**    | **Signed-in owner account only** in v1 (no Plex Home / Managed User switching).                                                                                                                                                                                                                                                                                                                                                                              |
| **Token security**   | Store `authToken` and per-server `accessToken` / manual token in an atomic owner-only **`chmod 0600` file** (`~/Library/Application Support/Drums/plex_secrets.json`, behind `SecretStore` so Apple Developer ID signed releases can swap in macOS Keychain later — never `localStorage`, `manifest.json`, `source_ref.json`, or `plex_config.json`). Always send `X-Plex-Token` as an **HTTP header** — never in query strings or WebView `<img src>` URLs. |
| **Token hierarchy**  | Send the user's `authToken` only to `plex.tv` (e.g., `GET https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1`). Always send the server's scoped **`accessToken`** when calling PMS endpoints. Handle `401 Unauthorized` with a re-sign-in prompt (no 7-day Ed25519 JWT flow).                                                                                                                                              |
| **Custom/Tailscale** | First-class **user-configured Server URL** that may resolve to a **Tailscale IP** (e.g., `http://100.x.y.z:32400`, `http://gen10:32400`, `https://gen10.<tailnet>.ts.net:32400`, or LAN hostname) — probed **first**, ahead of `/api/v2/resources` candidates.                                                                                                                                                                                               |
| **Relay policy**     | **Blocked by default; requires explicit user approval.** Show a warning explaining Plex Relay bandwidth throttling (~1–2 Mbps) and require an opt-in confirmation before connecting or downloading over relay.                                                                                                                                                                                                                                               |
| **Media policy**     | **Raw original bytes only, strict simple-file guard.** Always request `GET {baseUrl}{part.key}` (without `?download=1` first; fall back to `?download=1` only if needed; **never** use `/music/:/transcode/universal/start`). Reject multi-part, multichannel (`>2` ch), and unsupported codecs cleanly.                                                                                                                                                     |
| **Browsing scope**   | Music library section selector (`type === "artist"`) + **Search** (`hubs/search`) + **Artist → Album → Track** hierarchy browse. No Playlists, Recently Added, or Sonic/Mood radio in v1.                                                                                                                                                                                                                                                                    |
| **Source caching**   | Keep downloaded Plex audio inside `tracks/<trackId>/source.<ext>` (`managedByApp: true` in `source_ref.json`) so `Orig + Click` audition and `Re-separate (High Quality)` work offline. Provide an explicit **"Clear cached source"** button that deletes only app-managed `source.<ext>` files.                                                                                                                                                             |

### Connection Probe Priority (Concurrent `/identity` Probe, 2–3 s Timeout)

1. **Custom / Tailscale URL** (if configured by the user — e.g. `http://100.x.y.z:32400` or Tailscale MagicDNS).
2. **Discovered local direct** (`local == true && relay == false`): advertise `uri`, plus an automatic direct `http://{address}:{port}` fallback if `*.plex.direct` fails DNS resolution (common on routers/Pi-hole/pfSense/UniFi with DNS rebinding protection enabled; avoids requiring router config when PMS Secure Connections is _Preferred_).
3. **Discovered remote direct** (`local == false && relay == false`).
4. **Discovered Plex Relay** (`relay == true`): **never used automatically**; if no higher-priority connection succeeds and a relay candidate exists, surface `relayApprovalRequired: true` so the user can explicitly approve relay use.

### Strict Simple-File Guard & `Media[]` Selection

Before downloading any track, validate candidate `Media[]` objects against the codecs currently enabled end-to-end across both `tools/drums-extract/` (`soundfile` + `ffmpeg` → `soxr_hq`) and `crates/drums-engine/Cargo.toml` (`symphonia = "0.5"` features: **`flac`, `pcm`, `wav`, `aac`, `isomp4`, `mp3`**):

- **Require exactly 1 part** (`Part.length === 1`) — reject multi-part tracks with a descriptive message.
- **Require mono or stereo** (`audioChannels <= 2`) — reject multichannel/surround tracks (`>2` ch).
- **Require a supported simple `(audioCodec, container)` pair:**
  - Validate **both** `audioCodec` and `container` (not just `audioCodec`, because PMS reports AIFF as `audioCodec="pcm", container="aiff"`).
  - Accepted out of the box (matches `crates/drums-engine/Cargo.toml` `symphonia` features): `flac/flac`, `pcm/wav`, `aac/mp4`, `mp3/mp3`.
  - Rejected (keeping `symphonia` untouched): `pcm/aiff`, `alac`, `ogg`, `vorbis`, `opus`, `dsf`, `dff`, `wma`, DRM-protected streams.
- **Multi-version ranking:** If a track contains multiple `Media[]` entries (e.g., merged MP3 + FLAC duplicate), filter to valid simple entries and automatically select the best: lossless (`flac`, `wav`, `pcm`) > lossy (`aac`, `mp3`), preferring `audioChannels === 2`, then highest `samplingRate` and `bitrate`.

---

## 2. Architecture & Data Flow

```mermaid
flowchart TB
    subgraph UI["Shared React UI (src/ui/tracks/)"]
        Tabs["TrackLibraryView (Prepared | Plex tabs — desktop only)"]
        Conn["PlexConnectionPanel (PIN OAuth / Manual URL / Tailscale / Relay gate)"]
        Browse["Search + Artist → Album → Track Browser"]
    end

    subgraph App["src/app/"]
        PlexHook["usePlexCatalog()"]
        LibHook["useTrackLibrary()"]
    end

    subgraph Platform["src/platform/"]
        Types["types.ts (PlexCatalogService + TrackLibraryService)"]
        TauriPlex["tauriPlexCatalog.ts (desktop only)"]
        WebPlex["webPlexCatalog.ts (supported: false stub)"]
    end

    subgraph Rust["src-tauri/src/"]
        PlexRs["plex.rs (reqwest + 0600 FileSecretStore + Discovery + Simple-File Guard)"]
        LibRs["track_library.rs (Bundle storage + Clear cached source + Extraction runner)"]
        Config["plex_config.json (non-secret settings) + plex_secrets.json (0600 tokens)"]
    end

    subgraph External["Plex & Local Pipeline"]
        PlexTv["plex.tv (/api/v2/pins, /api/v2/resources)"]
        PMS["Plex Media Server (LAN / Tailscale / Remote / Opt-in Relay)"]
        Extract["tools/drums-extract/ (BeatMap → background demucs-mlx stems)"]
        Disk["~/Library/Application Support/Drums/tracks/<trackId>/"]
    end

    Tabs --> Conn
    Tabs --> Browse
    Conn --> PlexHook
    Browse --> PlexHook
    Browse --> LibHook
    PlexHook --> Types
    LibHook --> Types
    Types --> TauriPlex
    Types --> WebPlex
    TauriPlex -->|"Tauri invoke() + track-extraction-job events"| PlexRs
    PlexRs --> Config
    PlexRs <--> PlexTv
    PlexRs <-->|"X-Plex-Token header"| PMS
    PlexRs -->|"stream source.<ext> + SHA-256"| LibRs
    LibRs --> Extract
    LibRs --> Disk
    Extract --> Disk
```

### Updated Local Bundle Layout

```text
~/Library/Application Support/Drums/
  plex_config.json                     # Non-secret config only (clientIdentifier, server ID, library ID, customServerUrl, allowRelay)
  plex_secrets.json                    # Owner-only (chmod 0600) token bundle; deleted on Disconnect
  tracks/<trackId>/
    manifest.json                      # Adds optional plexSource (NO tokens, NO URLs, NO local paths)
    source_ref.json                    # Adds optional origin: 'local' | 'plex' and managedByApp: boolean
    source.<ext>                       # Cached raw Plex download (present until "Clear cached source")
    thumb.jpg                          # Optional resized album art cached locally via Rust
    peaks.bin                          # Int8 min/max waveform peaks @ 100 Hz
    beatmaps/
      rev-0001.draft.v1.json
      latest.json
    logits/<sourceHash>/
      beat_logits.f16
      downbeat_logits.f16
      logits_meta.json
    stems/<contentHash>/
      no_drums.flac
      drums.flac
      peaks.bin
    exports/v51_sd/
```

- **`manifest.json` (`plexSource` addition):**
  - `serverMachineId`, `ratingKey`, `parentRatingKey?` (album/release key for clickable Plex Web deep links; lazily resolved & backfilled via `plex_open_album_web` for older imports), `guid?`, `partId`, `partSizeBytes`, `audioCodec`, `container`, `importedAt`.
  - Clean `title`, `artist` (`originalTitle || grandparentTitle`), and `album` (`parentTitle`).
  - **Zero tokens, zero server URLs, zero local filesystem paths** — remains portable if Phase B2 (`DrumsHub`) uploads bundles later.
- **`source_ref.json` (`origin` / `managedByApp` addition):**
  - Finder imports: `origin: 'local'`, `managedByApp: false` (never deleted by the app).
  - Plex downloads: `origin: 'plex'`, `managedByApp: true` (eligible for **"Clear cached source"**).

### Track Identity & Deduplication

- Plex `ratingKey` is **per-server and volatile** (can shift on database rebuilds, moves, or trash/bundle cleanup). Canonical `trackId` (`trk-<sha256[:16]>`) continues to come from the SHA-256 of the downloaded audio bytes.
- **Pre-download badge matching** (annotating Plex browse/search rows with `Prepared`, `Draft`, or `Prepare`):
  1. Exact `(plexSource.serverMachineId, plexSource.ratingKey)` match.
  2. Exact `plexSource.guid` match (e.g., `plex://track/...`).
  3. Fallback `(normalizedArtist, normalizedAlbum, normalizedTitle, |durationSec - track.durationSec| <= 1.5)`.
- **Post-download deduplication:** Streaming SHA-256 automatically derives the exact same `trackId` as a prior Finder import of the identical file, merging into the existing bundle without duplicating stems or BeatMaps.

---

## 3. Plex API Reference, Headers & Quirks

### Required Headers on Every `plex.tv` and PMS Request

```http
Accept: application/json
X-Plex-Client-Identifier: <persisted-uuid>
X-Plex-Product: Drums Timing Coach
X-Plex-Version: 0.1.0
X-Plex-Platform: macOS
X-Plex-Device: Mac
X-Plex-Token: <authToken for plex.tv | server accessToken for PMS>
```

_(Never pass `X-Plex-Token` as a query parameter.)_

### Endpoint Matrix

| Purpose                   | Method & URL                                                                                          | Key Params / Response Fields                                                                                                       |
| :------------------------ | :---------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| Create PIN challenge      | `POST https://plex.tv/api/v2/pins?strong=true`                                                        | Returns `{ id, code }`; open `https://app.plex.tv/auth#?clientID=<id>&code=<code>&context[device][product]=Drums%20Timing%20Coach` |
| Poll PIN authorization    | `GET https://plex.tv/api/v2/pins/{id}`                                                                | Poll every ~2 s until `authToken` is non-null (handle expiry / cancel cleanly)                                                     |
| Discover servers          | `GET https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1`            | Filter `provides.includes("server")`; read `clientIdentifier`, `name`, `accessToken`, `connections[]`                              |
| Probe server reachability | `GET {baseUrl}/identity`                                                                              | Returns `MediaContainer.machineIdentifier` (verifies URL reaches the expected server)                                              |
| List music libraries      | `GET {baseUrl}/library/sections`                                                                      | Filter `Directory` where `type === "artist"`; read `key` (section ID) and `title`                                                  |
| Unified search            | `GET {baseUrl}/hubs/search?query={q}&sectionId={id}&limit=25`                                         | Groups `Hub` rows by `type` (`artist`, `album`, `track`)                                                                           |
| List artists (paginated)  | `GET {baseUrl}/library/sections/{id}/all?type=8&X-Plex-Container-Start={s}&X-Plex-Container-Size={n}` | Optional `title=` filter; returns `Artist` metadata (`ratingKey`, `title`, `thumb`)                                                |
| List artist's albums      | `GET {baseUrl}/library/metadata/{artistRatingKey}/children`                                           | Returns `Album` metadata (`ratingKey`, `title`, `year`, `thumb`)                                                                   |
| List album's tracks       | `GET {baseUrl}/library/metadata/{albumRatingKey}/children`                                            | Returns `Track` metadata including `Media[].Part[]`                                                                                |
| Fetch single track detail | `GET {baseUrl}/library/metadata/{trackRatingKey}`                                                     | Used before download to re-validate `Media[]` / `Part[]` and pick best simple file                                                 |
| Download raw audio        | `GET {baseUrl}{part.key}`                                                                             | Original raw bytes (no transcode); try without `?download=1` first, fall back to `?download=1` on 403                              |
| Resized artwork thumbnail | `GET {baseUrl}/photo/:/transcode?width=160&height=160&minSize=1&upscale=1&url={encodedThumb}`         | Fetch in Rust and cache locally / return data URL; never leak `X-Plex-Token` to WebView                                            |

### Known PMS Quirks & Guards

- **Startup `503 Service Unavailable`:** Newly booted or maintaining PMS instances return `503` with `Retry-After` — retry with bounded exponential backoff.
- **Compilation albums:** When `grandparentTitle` is `"Various Artists"`, Plex puts the real track artist in **`originalTitle`**. Always resolve `artist = originalTitle || grandparentTitle`.
- **Durations are in milliseconds:** Convert PMS `duration` (ms) to `durationSec = duration / 1000`.
- **`hubs/search` default `limit=3`:** Always pass `limit=25` and `sectionId={selectedLibraryId}`.
- **No accidental scrobbling (verified in P0):** `GET {part.key}` leaves `viewCount` and `lastViewedAt` unchanged (PMS only scrobbles via `/:/timeline`).
- **`hubs/search` ignores `sectionId` for some non-music hubs (verified in P0):** Filter returned `Hub[]` strictly to `type ∈ {"artist", "album", "track"}` (PMS still returns `actor`, `director`, `show`, `movie`, `place` hubs alongside music results).
- **`Part.size` can differ from HTTP `Content-Length` on MP3s (verified in P0):** Use the HTTP response `Content-Length` (not `Part.size`) for download progress and completeness checks. FLAC matched `Part.size` byte-for-byte.
- **Stale/missing library files return `404` (verified in P0):** Handle HTTP `404` (and `HEAD` returning `200` with `Content-Length: 0`) gracefully with a clear error advising a Plex library scan.
- **`samplingRate` / `bitDepth` require `/library/metadata/{ratingKey}`:** The bulk list endpoint (`type=10`) omits `Part.Stream` entries (`listEndpointHasStreamsCount: 0`); fetch `/library/metadata/{ratingKey}` before download.
- **Artists with 0 albums from `/children` (verified in P0):** Some artists listed by `type=8` (e.g., compilation/single-track appearances) return an empty array from `GET /library/metadata/{artistKey}/children`. Handle empty album lists cleanly in the Artist → Album browser.
- **Preserve Plex metadata across extraction:** `tools/drums-extract` (`extract-beatmap`) writes `manifest.json` from file tags. Merge `plexSource` and Plex `title` / `artist` / `album` onto `manifest.json` in `track_library.rs` **after** `extract-beatmap` finishes (or pass overrides) so Plex metadata is never clobbered.

---

## 4. Interface Contracts & ESLint Guardrails

### New Contracts in `src/platform/types.ts`

Re-export these from `src/platform/index.ts` and `src/app/usePlexCatalog.ts` so `src/ui/**` never imports `src/platform/**` (enforced by `eslint.config.js`).

```ts
export type PlexConnectionKind = 'custom' | 'local' | 'remote' | 'relay';
export type PlexAuthStatus = 'signed-out' | 'pending-pin' | 'signed-in';

export interface PlexSourceProvenance {
  readonly serverMachineId: string;
  readonly ratingKey: string;
  readonly guid?: string;
  readonly partId: string;
  readonly partSizeBytes?: number;
  readonly audioCodec: string;
  readonly container: string;
  readonly importedAt: string;
}

export interface PlexConnectionState {
  readonly authStatus: PlexAuthStatus;
  readonly accountName: string | null;
  readonly selectedServerId: string | null;
  readonly selectedServerName: string | null;
  readonly selectedLibraryId: string | null;
  readonly customServerUrl: string | null;
  readonly activeBaseUrl: string | null;
  readonly connectionKind: PlexConnectionKind | null;
  readonly allowRelay: boolean;
  readonly relayApprovalRequired: boolean;
  readonly lastError: string | null;
}

export interface PlexPinAuthChallenge {
  readonly pinId: number;
  readonly code: string;
  readonly authUrl: string;
  readonly expiresAt?: string | null;
}

export interface PlexServerSummary {
  readonly clientIdentifier: string;
  readonly name: string;
  readonly owned: boolean;
  readonly hasDirectConnection: boolean;
  readonly hasRelayConnection: boolean;
}

export interface PlexLibrarySection {
  readonly sectionId: string;
  readonly title: string;
}

export interface PlexArtistItem {
  readonly ratingKey: string;
  readonly title: string;
  readonly thumbPath?: string | null;
}

export interface PlexAlbumItem {
  readonly ratingKey: string;
  readonly title: string;
  readonly artistTitle: string;
  readonly year?: number | null;
  readonly thumbPath?: string | null;
}

export interface PlexTrackItem {
  readonly ratingKey: string;
  readonly guid?: string | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly trackNumber?: number | null;
  readonly durationSec: number;
  readonly audioCodec: string | null;
  readonly container: string | null;
  readonly samplingRate: number | null;
  readonly bitrate: number | null;
  readonly audioChannels: number | null;
  readonly fileSizeBytes: number | null;
  readonly thumbPath?: string | null;
  readonly eligible: boolean;
  readonly ineligibleReason: string | null;
}

export interface PlexSearchResults {
  readonly artists: readonly PlexArtistItem[];
  readonly albums: readonly PlexAlbumItem[];
  readonly tracks: readonly PlexTrackItem[];
}

export interface PlexPagedArtists {
  readonly items: readonly PlexArtistItem[];
  readonly totalSize: number;
  readonly offset: number;
}

export interface PlexCatalogService {
  readonly supported: boolean;
  getConnectionState(): Promise<PlexConnectionState>;
  startPinAuth(): Promise<PlexPinAuthChallenge>;
  pollPinAuth(pinId: number): Promise<PlexConnectionState>;
  connectManual(serverUrl: string, token: string): Promise<PlexConnectionState>;
  disconnect(): Promise<void>;
  listServers(): Promise<readonly PlexServerSummary[]>;
  selectServer(serverId: string): Promise<PlexConnectionState>;
  setCustomServerUrl(url: string | null): Promise<PlexConnectionState>;
  setAllowRelay(allow: boolean): Promise<PlexConnectionState>;
  listMusicLibraries(): Promise<readonly PlexLibrarySection[]>;
  selectLibrary(sectionId: string): Promise<PlexConnectionState>;
  search(query: string): Promise<PlexSearchResults>;
  listArtists(opts?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly filter?: string;
  }): Promise<PlexPagedArtists>;
  listArtistAlbums(artistRatingKey: string): Promise<readonly PlexAlbumItem[]>;
  listAlbumTracks(albumRatingKey: string): Promise<readonly PlexTrackItem[]>;
  importTrack(ratingKey: string): Promise<TrackManifest>;
  getThumbDataUrl?(thumbPath: string): Promise<string | null>;
}
```

### Additions to Existing Platform Contracts

- **`PlatformCapabilities`:** add `readonly supportsPlexCatalog: boolean` (`false` on web, `true` on desktop).
- **`PlatformServices`:** add `readonly plexCatalog: PlexCatalogService`.
- **`ExtractionJobStage`:** extend union with `'download-source'`.
- **`TrackManifest`:** add optional `readonly plexSource?: PlexSourceProvenance`.
- **`TrackSummary`:** add optional `readonly sourceManagedByApp?: boolean` and `readonly plexSource?: PlexSourceProvenance`.
- **`TrackLibraryService`:** add optional `clearCachedSource?(trackId: string): Promise<void>`.

### Code-Splitting & ESLint Guardrails

- Keep `src/core/**` completely untouched and pure.
- Import `src/platform/tauriPlexCatalog.ts` **only** inside `src/platform/tauriPlatform.ts` so the static GitHub Pages bundle (`npm run build`) remains unaffected and code-split.
- `src/ui/**` accesses Plex strictly through `src/app/usePlexCatalog.ts` and `src/app/useTrackLibrary.ts`.

---

## 5. Phased Implementation Milestones (`P0` → `P3`)

### P0 — Live PMS Smoke-Test & Codec Verification ✅

Verified on 2027-01-02 using a read-only Python stdlib PIN OAuth probe against `plex.joekearney.co.uk` (PMS `1.43.6.11212-fa660d0cd`, scoped server `accessToken` matched, **0** relay connections):

- **Connectivity & probing:** Both custom URLs responded `200 OK` (`http://plex.tanners.joekearney.co.uk:32400` in **13–32 ms**, `http://gen10:32400` in **51 ms**). Discovered `/api/v2/resources` returned 13 connections (including working `*.plex.direct` Tailscale & LAN HTTPS in ~83–87 ms and 7 unreachable interfaces timing out at ~3 s), confirming the need for **concurrent `/identity` probing** with the custom URL probed first.
- **Music library codec audit (6 sections, 17,369 total track entries; `Music` section 10 = 6,993 tracks):**
  - `flac/flac`: **15,410** (88.72%)
  - `mp3/mp3`: **1,900** (10.94%)
  - `aac/mp4`: **35** (0.20%)
  - `pcm/aiff`: **14** (0.08% — 7 in `Classical`, 7 in `Music`)
  - `pcm/wav`: **10** (0.06%)
  - **100%** stereo (`audioChannels === 2`), **100%** single `Media`, **100%** single `Part`, **0** `alac` / `ogg` / `vorbis` / `opus` / `dsf` / `wma`.
  - **Decision:** Keep `crates/drums-engine/Cargo.toml` `symphonia` features unchanged (`flac`, `pcm`, `wav`, `aac`, `isomp4`, `mp3` — **99.92%** / 17,355 of 17,369 supported) and validate **both** `audioCodec` and `container` so the 7 unique `pcm/aiff` files are cleanly rejected.
- **Metadata & artwork:** `guid` populated on **100%** of tracks; `bpm` / `tempo` populated on **0%**; `originalTitle` populated on **28.4%** (`1,988 / 6,993`) of `Music` tracks (confirming `originalTitle || grandparentTitle` fallback). `/photo/:/transcode?width=160&height=160` returned `200 OK` `image/jpeg` (`3.8–5.3 KB`).
- **Raw `Part.key` download & scrobble check:** Across all live sections (`Classical`, `DJ Mixes`, `DJ Music`, `Music`, `Non-classical`), `GET {part.key}` without `?download=1` returned **`206 Partial Content`**, `Accept-Ranges: bytes`, no `Content-Disposition`, first 64 KB **byte-identical** to `?download=1`, and **`viewCount` / `lastViewedAt` unchanged**. MP3 `Content-Length` differed slightly from `Part.size` (4.7–78 KB), while FLAC matched exactly. Stale tracks in `Old music` returned `404` (and `HEAD 200` with `Content-Length: 0`).
- **Browse/search quirks:** `/hubs/search` returned non-music hubs (`actor`, `director`, `show`, `movie`, `place`) alongside `artist`/`album`/`track` even with `sectionId` set; some `type=8` artists (e.g., `Bryan Adams` in `Music`) returned `0` albums from `/library/metadata/{artistKey}/children`. Both quirks are documented in §3 for P1/P2 handling.

### P1 — Rust Plex Client, `0600` Secret Store Auth, Streaming Import & Platform Seam ✅

- **Dependencies (`src-tauri/Cargo.toml`):** added `base64`, `futures-util`, `reqwest` v0.13 (**`native-tls`** / Apple `Security.framework`, `json`, `stream`, `http2`, `charset`, `system-proxy` — used `native-tls` because `cmake` is not installed for `aws-lc-rs`/`rustls`), `tokio` (`rt-multi-thread`, `macros`, `time`, `sync`), `url`, and `uuid` (`v4`). Removed `keyring` in favor of the zero-prompt `0600` `FileSecretStore` for self-built macOS apps. Left `crates/drums-engine/Cargo.toml` untouched.
- **Created `src-tauri/src/plex.rs`:**
  - Non-secret config persistence at `~/Library/Application Support/Drums/plex_config.json` (`clientIdentifier`, `authMode`, `accountName`, `selectedServerId`, `selectedServerName`, `selectedLibraryId`, `customServerUrl`, `allowRelay`).
  - `SecretStore` trait backed by `FileSecretStore` writing `~/Library/Application Support/Drums/plex_secrets.json` atomically with `0o600` permissions at temp-file creation time (single JSON bundle `plex_secrets_v1` cached in memory, removed on `Disconnect`; trait retained so Apple Developer ID signed releases can plug in macOS Keychain later) in production and `InMemorySecretStore` in unit tests; zero tokens in config, manifests, URLs, or logs.
  - Optional local self-signed code signing scripts (`./scripts/setup-local-codesign.sh`, `scripts/tauri-cargo-runner.sh`, `scripts/desktop-dev.sh`, `scripts/desktop-build.sh`) remain available for signing `.app` bundles.
  - PIN OAuth flow (`plex_auth_start` launching `/usr/bin/open`, `plex_auth_poll`, `plex_disconnect`) + manual URL/token fallback (`plex_connect_manual`).
  - `/api/v2/resources` discovery + concurrent `/identity` connection prober honoring §1 priority (Custom/Tailscale → Local direct with `*.plex.direct` HTTP fallback → Remote direct → Relay **only when `allowRelay === true`**; otherwise `relayApprovalRequired: true`).
  - Bounded retry on PMS `503 Service Unavailable` + `Retry-After`.
  - Music browse/search commands: `plex_list_libraries`, `plex_search` (filtering non-music hubs strictly to `artist`/`album`/`track`), `plex_list_artists`, `plex_list_artist_albums` (empty album lists handled cleanly), `plex_list_album_tracks`, `plex_get_thumb_data_url` (resized via `/photo/:/transcode`).
  - Strict simple-file guard matching `symphonia` v0.5 (`flac/flac`, `pcm/wav`, `wav/wav`, `aac/mp4`, `aac/m4a`, `mp3/mp3`; rejecting `pcm/aiff`, `alac/mp4`, `vorbis/ogg`, multi-part, and `>2` ch) + lossless/stereo `Media[]` ranking.
  - Streaming downloader (`plex_import_track`): re-validates `/library/metadata/{ratingKey}`, tries raw `Part.key` first (falls back to `?download=1` only on `403`), handles `404` cleanly, uses HTTP `Content-Length` (not `Part.size`), streams with throttled `download-source` progress events and live SHA-256, moves atomically into `tracks/<trackId>/source.<ext>`, caches resized `thumb.jpg` best-effort, and invokes `track_library::import_plex_downloaded_file` to extract BeatMap, stamp Plex metadata + `plexSource`, mark `source_ref.json` `origin: 'plex'` / `managedByApp: true`, and start background `preview` separation.
- **Updated `src-tauri/src/track_library.rs`:**
  - Exposed shared helpers (`pub(crate)`), added `resolve_app_data_root()`, added `source_managed_by_app` & `plex_source` to `TrackSummaryDto`, added `import_plex_downloaded_file()`, and added `clear_cached_source_in_dir()` / `clear_cached_source()` (refuses unmanaged files and paths outside `bundle_dir`).
- **Registered commands in `src-tauri/src/lib.rs`:** `library_clear_cached_source` and all 17 `plex_*` commands.
- **TypeScript platform adapters:**
  - Updated `src/platform/types.ts` & `src/platform/index.ts` (`supportsPlexCatalog`, `ExtractionJobStage` `'download-source'`, `Plex*` DTOs, `PlexCatalogService`, `clearCachedSource?`).
  - Created `src/platform/tauriPlexCatalog.ts` and `src/platform/webPlexCatalog.ts` (`supported: false` stub), wired into `tauriPlatform.ts` (code-split) and `webPlatform.ts`, plus `clearCachedSource()` in `tauriTrackLibrary.ts` and `'download-source'` label in `TrackLibraryView.tsx`.
- **Verified (zero warnings):**
  - `cargo test --manifest-path src-tauri/Cargo.toml`: **12 passed, 0 failed** (7 new `plex` tests + 2 new `clear_cached_source` tests).
  - `cargo test --manifest-path crates/drums-engine/Cargo.toml`: **32 passed, 0 failed**.
  - `./scripts/dev npm run lint && typecheck && test && build`: **29 test files / 191 tests passed**, `tauriPlexCatalog` code-split into `tauriPlatform` chunk.
  - _Pre-download dedup badge matching (`serverMachineId`/`ratingKey` → `guid` → metadata fallback) will be implemented alongside the Browse UI in P2 (`usePlexCatalog` / `TrackLibraryView`)._

### P2 — `usePlexCatalog` Hook & Track Library Plex UI (`src/app/`, `src/ui/tracks/`) ✅

- **Pure helpers & tests (`src/app/plexHelpers.ts`, `src/app/plexHelpers.test.ts`):** `normalizeMetadataKey`, 3-tier `findPreparedTrackForPlexItem` (`(serverMachineId, ratingKey)` → `guid` → normalized metadata + `±1.5 s`), `getPlexImportJobForRatingKey`, `formatPlexAudioBadge`, `formatFileSizeMb`, `formatConnectionKindLabel`, and `isPlexConnected` (**6 unit tests passing**).
- **Hooks (`src/app/usePlexCatalog.ts`, `src/app/useTrackLibrary.ts`):**
  - Added lazy-booting `usePlexCatalog({ enabled, onTrackImported })` managing connection state, PIN OAuth polling with cancel/unmount cleanup, manual connect, server/library selection, custom Tailscale URL, relay opt-in, debounced Search & artist filter (with stale-request sequence guards), Artist → Album → Track navigation, and `importTrack`.
  - Exposed `clearCachedSource(trackId)` on `useTrackLibrary`.
- **UI components (`src/ui/tracks/`, semantic `tokens.css` variables only):**
  - Created `PlexConnectionPanel.tsx` (+ CSS Module): compact connected status bar with music library selector & connection badge, **Sign in with Plex** PIN OAuth flow, **Server URL (Tailscale / LAN)** form probed first, server selector, explicit **Relay approval** warning & opt-in confirmation, collapsible **Manual Server URL & Token** form, and **Disconnect**.
  - Created `PlexBrowserPanel.tsx` (+ CSS Module): debounced Search (Artists / Albums / Tracks drill-down), **Artist → Album → Track** breadcrumb browser with pagination & artist filter, empty-albums fallback offering `"Search tracks by <artist>"` (handles P0 compilation/guest-artist quirk), audio badges, inline rejection pills for ineligible files, live progress bars, and `Prepare` / `Practice` / `Verify Click` actions.
  - Updated `TrackLibraryView.tsx` (+ CSS Module) and `src/App.tsx`: desktop-only (`plex.supported`) **Prepared | Plex** tab switcher, `Plex` / `Source cleared` pills, and **"Clear cached source"** button for app-managed downloads (`sourceManagedByApp && hasSourceAudio`).
- **Verified:** `lint`, `typecheck`, `test` (**30 test files, 197 passed**), `build`, and `cargo test --manifest-path src-tauri/Cargo.toml` (**12 passed**) all pass cleanly.

### P3 — Verification, Docs Maintenance & Optional Future Phase B2 ✅ (Manual E2E Pending)

- **Automated Verification Gate ✅:**
  - `./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build`
  - `cargo test --manifest-path src-tauri/Cargo.toml`
  - `cargo test --manifest-path crates/drums-engine/Cargo.toml`
- **Mandatory Docs Maintenance ✅:**
  - Updated `docs/PLAN.md` (Phase B1 `P0`–`P3` checkboxes + **ADR-015** capturing Direct Desktop Plex auth, `native-tls`, Tailscale/relay policy, and strict `(audioCodec, container)` simple-file guard).
  - Updated `docs/ARCHITECTURE.md` (`PlexCatalogService`, `usePlexCatalog`, `plexHelpers`, `clearCachedSource`, `plex.rs`).
  - Updated `docs/STANDALONE_DESKTOP.md` (Desktop M3 progress).
- **Manual macOS End-to-End Check (run via `./scripts/dev npm run desktop:dev`):**
  - Sign in via Plex PIN OAuth in the system browser; confirm `plex_secrets.json` (`0600`) persists across app restarts and rebuilds with zero Keychain prompts, and is deleted on Disconnect.
  - Configure `http://plex.tanners.joekearney.co.uk:32400` (or `http://gen10:32400`) and verify it resolves as `Custom / Tailscale` ahead of discovered connections.
  - Confirm Relay is blocked until explicitly approved (if tested on a relay-only network).
  - Exercise Search and Artist → Album → Track drill-down (including a compilation album verifying `originalTitle` and an artist with 0 standalone albums).
  - Import both a FLAC and an M4A/MP3 track; verify `download-source` → `extract-beatmap` → background `separate-stems` completes cleanly and duplicates against a prior Finder import of the same bytes.
  - Verify a `pcm/aiff` track is rejected cleanly before download.
  - Verify `Orig + Click` audition in `/tracks/:trackId/click`, `Re-separate (High Quality)`, and **"Clear cached source"** (confirms `source.<ext>` removed while stems + BeatMap remain playable, and Finder-imported files are never touched).
- **Optional Future Phase B2 (`DrumsHub` on Gen10):**
  - If multi-device browser/Android tablet access to Plex and prepared tracks is ever wanted later, deploy the `DrumsHub` `/api/v1/plex/*` proxy described in [docs/DRUMLESS_AND_BEATMAP.md](DRUMLESS_AND_BEATMAP.md) behind the exact same `PlexCatalogService` + `TrackLibraryService` seams — zero UI rewrites required.

//! Direct macOS Desktop → Plex Media Server (PMS) client (Phase B1).
//!
//! - Owner account only in v1 (no Plex Home / managed user switching).
//! - Primary auth: Plex PIN OAuth (`plex.tv/api/v2/pins` + `/api/v2/resources`).
//! - Fallback auth: Manual Server URL (e.g. Tailscale / LAN) + `X-Plex-Token`.
//! - All tokens are stored exclusively in an owner-only (`chmod 0600`) local file
//!   `~/Library/Application Support/Drums/plex_secrets.json` (never in JSON config,
//!   `manifest.json`, `source_ref.json`, query strings, or WebView image URLs).
//! - Connection priority: Custom/Tailscale URL → Local direct (+ HTTP fallback
//!   for `*.plex.direct` DNS-rebind failures) → Remote direct → Relay (only
//!   when explicitly approved via `allowRelay`).
//! - Strict simple-file guard matching `crates/drums-engine` `symphonia` v0.5:
//!   exactly 1 `Part`, 1–2 channels, `(audioCodec, container)` in
//!   `{ flac/flac, pcm/wav, wav/wav, aac/mp4, aac/m4a, mp3/mp3 }`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::future::join_all;
use futures_util::StreamExt as _;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER};
use reqwest::{Client, Method, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use url::Url;
use uuid::Uuid;

use crate::track_library::{
    self, atomic_write_bytes, atomic_write_json, derive_track_id, emit_job, next_job_id,
    next_temp_suffix, read_json_file, resolve_app_data_root, resolve_tracks_root, utc_now_iso,
    ExtractionJobEventDto, Sha256,
};

const SECRETS_FILE_NAME: &str = "plex_secrets.json";
const SECRETS_BUNDLE_KEY: &str = "plex_secrets_v1";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlexSecretBundle {
    #[serde(default)]
    auth_token: Option<String>,
    #[serde(default)]
    manual_token: Option<String>,
    #[serde(default)]
    server_tokens: HashMap<String, String>,
}
const PLEX_PRODUCT: &str = "Drums Timing Coach";
const PLEX_VERSION: &str = env!("CARGO_PKG_VERSION");
const PLEX_PLATFORM: &str = "macOS";
const PLEX_DEVICE: &str = "Mac";

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const API_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_503_RETRIES: usize = 3;
const MAX_503_DELAY: Duration = Duration::from_secs(5);
const PROGRESS_THROTTLE_INTERVAL: Duration = Duration::from_millis(150);
const PROGRESS_THROTTLE_BYTES: u64 = 256 * 1024;

// ---------------------------------------------------------------------------
// Public DTOs (camelCase JSON matching `src/platform/types.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexConnectionStateDto {
    pub auth_status: String,
    pub account_name: Option<String>,
    pub selected_server_id: Option<String>,
    pub selected_server_name: Option<String>,
    pub selected_library_id: Option<String>,
    pub custom_server_url: Option<String>,
    pub active_base_url: Option<String>,
    pub connection_kind: Option<String>,
    pub allow_relay: bool,
    pub relay_approval_required: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlexPinAuthChallengeDto {
    pub pin_id: u64,
    pub code: String,
    pub auth_url: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexServerSummaryDto {
    pub client_identifier: String,
    pub name: String,
    pub owned: bool,
    pub has_direct_connection: bool,
    pub has_relay_connection: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexLibrarySectionDto {
    pub section_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexArtistItemDto {
    pub rating_key: String,
    pub title: String,
    pub thumb_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexAlbumItemDto {
    pub rating_key: String,
    pub title: String,
    pub artist_title: String,
    pub year: Option<u32>,
    pub thumb_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlexTrackItemDto {
    pub rating_key: String,
    pub guid: Option<String>,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_number: Option<u32>,
    pub duration_sec: f64,
    pub audio_codec: Option<String>,
    pub container: Option<String>,
    pub sampling_rate: Option<u32>,
    pub bitrate: Option<u32>,
    pub audio_channels: Option<u32>,
    pub file_size_bytes: Option<u64>,
    pub thumb_path: Option<String>,
    pub eligible: bool,
    pub ineligible_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlexSearchResultsDto {
    pub artists: Vec<PlexArtistItemDto>,
    pub albums: Vec<PlexAlbumItemDto>,
    pub tracks: Vec<PlexTrackItemDto>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlexPagedArtistsDto {
    pub items: Vec<PlexArtistItemDto>,
    pub total_size: usize,
    pub offset: usize,
}

// ---------------------------------------------------------------------------
// Secret storage abstraction (`0600` local file in production, memory in tests)
// ---------------------------------------------------------------------------

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

struct FileSecretStore {
    path: PathBuf,
    io_lock: Mutex<()>,
}

impl FileSecretStore {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            io_lock: Mutex::new(()),
        }
    }

    fn read_map_locked(&self) -> Result<BTreeMap<String, String>, String> {
        match fs::read_to_string(&self.path) {
            Ok(raw) => Ok(serde_json::from_str::<BTreeMap<String, String>>(&raw).unwrap_or_default()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(format!("Failed to read Plex secrets file: {e}")),
        }
    }

    fn write_map_locked(&self, map: &BTreeMap<String, String>) -> Result<(), String> {
        if map.is_empty() {
            return match fs::remove_file(&self.path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("Failed to remove Plex secrets file: {e}")),
            };
        }

        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create Plex secrets directory: {e}"))?;
        }

        let bytes = serde_json::to_vec_pretty(map)
            .map_err(|e| format!("Failed to serialize Plex secrets file: {e}"))?;
        let tmp_path = self
            .path
            .with_extension(format!("json.tmp-{}", next_temp_suffix()));

        let write_result = (|| -> Result<(), String> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            opts.mode(0o600);
            let mut file = opts
                .open(&tmp_path)
                .map_err(|e| format!("Failed to create Plex secrets temp file: {e}"))?;
            file.write_all(&bytes)
                .map_err(|e| format!("Failed to write Plex secrets temp file: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("Failed to sync Plex secrets temp file: {e}"))?;
            drop(file);
            #[cfg(unix)]
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("Failed to set 0600 permissions on Plex secrets file: {e}"))?;
            fs::rename(&tmp_path, &self.path)
                .map_err(|e| format!("Failed to save Plex secrets file: {e}"))?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = fs::remove_file(&tmp_path);
        }
        write_result
    }
}

impl SecretStore for FileSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let _guard = self.io_lock.lock().expect("plex secrets io mutex");
        let map = self.read_map_locked()?;
        Ok(map.get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let _guard = self.io_lock.lock().expect("plex secrets io mutex");
        let mut map = self.read_map_locked()?;
        map.insert(key.to_string(), value.to_string());
        self.write_map_locked(&map)
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let _guard = self.io_lock.lock().expect("plex secrets io mutex");
        let mut map = self.read_map_locked()?;
        if map.remove(key).is_some() {
            self.write_map_locked(&map)?;
        }
        Ok(())
    }
}

fn secrets_path() -> PathBuf {
    resolve_app_data_root().join(SECRETS_FILE_NAME)
}

// ---------------------------------------------------------------------------
// Non-secret persisted config (`plex_config.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlexConfig {
    client_identifier: String,
    #[serde(default = "default_auth_mode")]
    auth_mode: String, // "none" | "pin" | "manual"
    #[serde(default)]
    account_name: Option<String>,
    #[serde(default)]
    selected_server_id: Option<String>,
    #[serde(default)]
    selected_server_name: Option<String>,
    #[serde(default)]
    selected_library_id: Option<String>,
    #[serde(default)]
    custom_server_url: Option<String>,
    #[serde(default)]
    allow_relay: bool,
}

fn default_auth_mode() -> String {
    "none".to_string()
}

impl Default for PlexConfig {
    fn default() -> Self {
        Self {
            client_identifier: Uuid::new_v4().to_string(),
            auth_mode: default_auth_mode(),
            account_name: None,
            selected_server_id: None,
            selected_server_name: None,
            selected_library_id: None,
            custom_server_url: None,
            allow_relay: false,
        }
    }
}

fn config_path() -> PathBuf {
    resolve_app_data_root().join("plex_config.json")
}

fn load_config(path: &Path) -> PlexConfig {
    let Ok(Some(val)) = read_json_file(path) else {
        return PlexConfig::default();
    };
    serde_json::from_value(val).unwrap_or_default()
}

fn save_config(path: &Path, cfg: &PlexConfig) -> Result<(), String> {
    let val = serde_json::to_value(cfg).map_err(|e| format!("Failed to serialize Plex config: {e}"))?;
    atomic_write_json(path, &val)
}

// ---------------------------------------------------------------------------
// Connection discovery & pure helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct DiscoveredConnection {
    uri: String,
    address: Option<String>,
    port: Option<u16>,
    local: bool,
    relay: bool,
}

#[derive(Debug, Clone)]
struct DiscoveredPlexServer {
    client_identifier: String,
    name: String,
    owned: bool,
    access_token: Option<String>,
    connections: Vec<DiscoveredConnection>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CandidateConnection {
    url: String,
    kind: &'static str, // "custom" | "local" | "remote" | "relay"
    priority: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SelectedSimpleMedia {
    part_id: String,
    part_key: String,
    part_size_bytes: Option<u64>,
    audio_codec: String,
    container: String,
    ext: &'static str,
    audio_channels: u32,
    sampling_rate: Option<u32>,
    bitrate: Option<u32>,
    is_lossless: bool,
    codec_rank: u8,
}

fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Server URL cannot be empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid server URL '{trimmed}': {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Unsupported URL scheme '{other}'; use http:// or https://")),
    }
    if parsed.host_str().is_none() {
        return Err("Server URL must include a hostname or IP address".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Server URL must not include embedded credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Server URL must not include a query string or fragment".to_string());
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

fn validate_rating_key(key: &str) -> Result<&str, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(format!("Invalid Plex ratingKey: {key:?}"));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("Invalid Plex ratingKey: {key:?}"));
    }
    Ok(trimmed)
}

fn build_candidate_connections(
    custom_url: Option<&str>,
    server: &DiscoveredPlexServer,
    allow_relay: bool,
) -> (Vec<CandidateConnection>, bool) {
    let mut raw_candidates: Vec<CandidateConnection> = Vec::new();
    let mut has_blocked_relay = false;

    if let Some(custom) = custom_url {
        if let Ok(norm) = normalize_server_url(custom) {
            raw_candidates.push(CandidateConnection {
                url: norm,
                kind: "custom",
                priority: 0,
            });
        }
    }

    for conn in &server.connections {
        if conn.relay {
            if allow_relay {
                if let Ok(norm) = normalize_server_url(&conn.uri) {
                    raw_candidates.push(CandidateConnection {
                        url: norm,
                        kind: "relay",
                        priority: 3,
                    });
                }
            } else {
                has_blocked_relay = true;
            }
            continue;
        }

        if let Ok(norm) = normalize_server_url(&conn.uri) {
            let kind = if conn.local { "local" } else { "remote" };
            let priority = if conn.local { 1 } else { 2 };
            raw_candidates.push(CandidateConnection {
                url: norm.clone(),
                kind,
                priority,
            });

            // Automatic direct HTTP fallback for `*.plex.direct` local connections
            // in case the local router/DNS blocks DNS-rebinding responses.
            if conn.local {
                if let Ok(parsed) = Url::parse(&norm) {
                    let is_plex_direct = parsed
                        .host_str()
                        .map(|h| h.ends_with(".plex.direct"))
                        .unwrap_or(false);
                    if is_plex_direct {
                        if let Some(addr) = conn.address.as_deref().filter(|s| !s.is_empty()) {
                            let port = conn.port.unwrap_or(32400);
                            let host_part = if addr.contains(':') && !addr.starts_with('[') {
                                format!("[{addr}]")
                            } else {
                                addr.to_string()
                            };
                            let fallback = format!("http://{host_part}:{port}");
                            if let Ok(norm_fb) = normalize_server_url(&fallback) {
                                raw_candidates.push(CandidateConnection {
                                    url: norm_fb,
                                    kind: "local",
                                    priority: 1,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // Sort by priority (keeping insertion order inside the same priority), then dedup by URL.
    raw_candidates.sort_by_key(|c| c.priority);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for c in raw_candidates {
        if seen.insert(c.url.clone()) {
            out.push(c);
        }
    }
    (out, has_blocked_relay)
}

/// Strict simple-file guard matching `crates/drums-engine/Cargo.toml` `symphonia` v0.5 features:
/// `["flac", "pcm", "wav", "aac", "isomp4", "mp3"]`.
fn classify_simple_format(audio_codec: &str, container: &str) -> Option<(bool, u8, &'static str)> {
    match (audio_codec, container) {
        ("flac", "flac") => Some((true, 3, "flac")),
        ("pcm", "wav") | ("wav", "wav") => Some((true, 2, "wav")),
        ("aac", "mp4") | ("aac", "m4a") => Some((false, 1, "m4a")),
        ("mp3", "mp3") => Some((false, 0, "mp3")),
        _ => None,
    }
}

fn extract_stream_sampling_rate(part: &Value) -> Option<u32> {
    let streams = part.get("Stream")?.as_array()?;
    for s in streams {
        if s.get("streamType").and_then(|v| v.as_u64()) == Some(2) {
            if let Some(sr) = s.get("samplingRate").and_then(|v| v.as_u64()) {
                return u32::try_from(sr).ok();
            }
        }
    }
    None
}

fn evaluate_media_eligibility(media: &Value) -> Result<SelectedSimpleMedia, String> {
    let parts = media
        .get("Part")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Track has no media parts".to_string())?;
    if parts.len() != 1 {
        return Err(format!(
            "Multi-part tracks are not supported ({} parts)",
            parts.len()
        ));
    }
    let part = &parts[0];
    let part_key = part
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Track media part is missing a download key".to_string())?
        .to_string();
    let part_id = match part.get("id") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let part_size_bytes = part.get("size").and_then(|v| v.as_u64());

    let channels = media
        .get("audioChannels")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "Track is missing channel count metadata".to_string())?;
    if channels == 0 || channels > 2 {
        return Err(format!(
            "Unsupported channel count ({channels} ch); only mono/stereo files are supported"
        ));
    }
    let audio_channels = channels as u32;

    let audio_codec = media
        .get("audioCodec")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let container = media
        .get("container")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if audio_codec.is_empty() || container.is_empty() {
        return Err("Track is missing audio codec or container metadata".to_string());
    }

    let (is_lossless, codec_rank, ext) = classify_simple_format(&audio_codec, &container)
        .ok_or_else(|| format!("Unsupported format: {audio_codec}/{container}"))?;

    let sampling_rate = extract_stream_sampling_rate(part);
    let bitrate = media
        .get("bitrate")
        .and_then(|v| v.as_u64())
        .and_then(|b| u32::try_from(b).ok());

    Ok(SelectedSimpleMedia {
        part_id,
        part_key,
        part_size_bytes,
        audio_codec,
        container,
        ext,
        audio_channels,
        sampling_rate,
        bitrate,
        is_lossless,
        codec_rank,
    })
}

fn select_best_simple_media(medias: &[Value]) -> Result<SelectedSimpleMedia, String> {
    if medias.is_empty() {
        return Err("Track has no media versions".to_string());
    }
    let mut best: Option<SelectedSimpleMedia> = None;
    let mut first_reason: Option<String> = None;

    for media in medias {
        match evaluate_media_eligibility(media) {
            Ok(cand) => {
                let replace = match &best {
                    None => true,
                    Some(cur) => {
                        let cand_key = (
                            cand.is_lossless,
                            cand.audio_channels == 2,
                            cand.codec_rank,
                            cand.sampling_rate.unwrap_or(0),
                            cand.bitrate.unwrap_or(0),
                        );
                        let cur_key = (
                            cur.is_lossless,
                            cur.audio_channels == 2,
                            cur.codec_rank,
                            cur.sampling_rate.unwrap_or(0),
                            cur.bitrate.unwrap_or(0),
                        );
                        cand_key > cur_key
                    }
                };
                if replace {
                    best = Some(cand);
                }
            }
            Err(reason) => {
                if first_reason.is_none() {
                    first_reason = Some(reason);
                }
            }
        }
    }

    best.ok_or_else(|| first_reason.unwrap_or_else(|| "No supported media version found".to_string()))
}

fn value_as_string(val: Option<&Value>) -> Option<String> {
    match val {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn parse_discovered_servers(val: &Value) -> Vec<DiscoveredPlexServer> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let provides = item
            .get("provides")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !provides.split(',').any(|p| p.trim() == "server") {
            continue;
        }
        let Some(client_identifier) = value_as_string(item.get("clientIdentifier")) else {
            continue;
        };
        let name = value_as_string(item.get("name")).unwrap_or_else(|| "Plex Server".to_string());
        let owned = item.get("owned").and_then(|v| v.as_bool()).unwrap_or(false);
        let access_token = value_as_string(item.get("accessToken"));
        let mut connections = Vec::new();
        if let Some(conns) = item.get("connections").and_then(|v| v.as_array()) {
            for c in conns {
                if let Some(uri) = value_as_string(c.get("uri")) {
                    connections.push(DiscoveredConnection {
                        uri,
                        address: value_as_string(c.get("address")),
                        port: c
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .and_then(|p| u16::try_from(p).ok()),
                        local: c.get("local").and_then(|v| v.as_bool()).unwrap_or(false),
                        relay: c.get("relay").and_then(|v| v.as_bool()).unwrap_or(false),
                    });
                }
            }
        }
        out.push(DiscoveredPlexServer {
            client_identifier,
            name,
            owned,
            access_token,
            connections,
        });
    }
    out
}

fn parse_library_sections(val: &Value) -> Vec<PlexLibrarySectionDto> {
    let Some(dirs) = val
        .get("MediaContainer")
        .and_then(|mc| mc.get("Directory"))
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for d in dirs {
        if d.get("type").and_then(|v| v.as_str()) != Some("artist") {
            continue;
        }
        let Some(section_id) = value_as_string(d.get("key")) else {
            continue;
        };
        let title = value_as_string(d.get("title")).unwrap_or_else(|| "Music".to_string());
        out.push(PlexLibrarySectionDto { section_id, title });
    }
    out
}

fn parse_plex_artist_item(raw: &Value) -> Option<PlexArtistItemDto> {
    let rating_key = value_as_string(raw.get("ratingKey"))?;
    let title = value_as_string(raw.get("title"))?;
    let thumb_path = value_as_string(raw.get("thumb"));
    Some(PlexArtistItemDto {
        rating_key,
        title,
        thumb_path,
    })
}

fn parse_plex_album_item(raw: &Value) -> Option<PlexAlbumItemDto> {
    let rating_key = value_as_string(raw.get("ratingKey"))?;
    let title = value_as_string(raw.get("title"))?;
    let artist_title = value_as_string(raw.get("parentTitle")).unwrap_or_default();
    let year = raw
        .get("year")
        .and_then(|v| v.as_u64())
        .and_then(|y| u32::try_from(y).ok());
    let thumb_path = value_as_string(raw.get("thumb"));
    Some(PlexAlbumItemDto {
        rating_key,
        title,
        artist_title,
        year,
        thumb_path,
    })
}

fn parse_plex_track_item(raw: &Value) -> Option<PlexTrackItemDto> {
    let rating_key = value_as_string(raw.get("ratingKey"))?;
    let title = value_as_string(raw.get("title"))?;
    // Prefer `originalTitle` over `grandparentTitle` for compilations (28.4% of P0 Music tracks).
    let artist = value_as_string(raw.get("originalTitle"))
        .or_else(|| value_as_string(raw.get("grandparentTitle")))
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let album = value_as_string(raw.get("parentTitle")).unwrap_or_default();
    let guid = value_as_string(raw.get("guid"));
    let track_number = raw
        .get("index")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok());
    let duration_sec = raw
        .get("duration")
        .and_then(|v| v.as_f64())
        .map(|ms| ms / 1000.0)
        .unwrap_or(0.0);
    let thumb_path = value_as_string(raw.get("thumb"))
        .or_else(|| value_as_string(raw.get("parentThumb")));

    let medias = raw
        .get("Media")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    match select_best_simple_media(medias) {
        Ok(selected) => Some(PlexTrackItemDto {
            rating_key,
            guid,
            title,
            artist,
            album,
            track_number,
            duration_sec,
            audio_codec: Some(selected.audio_codec),
            container: Some(selected.container),
            sampling_rate: selected.sampling_rate,
            bitrate: selected.bitrate,
            audio_channels: Some(selected.audio_channels),
            file_size_bytes: selected.part_size_bytes,
            thumb_path,
            eligible: true,
            ineligible_reason: None,
        }),
        Err(reason) => {
            let m0 = medias.first();
            let p0 = m0
                .and_then(|m| m.get("Part"))
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first());
            Some(PlexTrackItemDto {
                rating_key,
                guid,
                title,
                artist,
                album,
                track_number,
                duration_sec,
                audio_codec: m0.and_then(|m| value_as_string(m.get("audioCodec"))),
                container: m0.and_then(|m| value_as_string(m.get("container"))),
                sampling_rate: p0.and_then(extract_stream_sampling_rate),
                bitrate: m0
                    .and_then(|m| m.get("bitrate"))
                    .and_then(|v| v.as_u64())
                    .and_then(|b| u32::try_from(b).ok()),
                audio_channels: m0
                    .and_then(|m| m.get("audioChannels"))
                    .and_then(|v| v.as_u64())
                    .and_then(|c| u32::try_from(c).ok()),
                file_size_bytes: p0.and_then(|p| p.get("size")).and_then(|v| v.as_u64()),
                thumb_path,
                eligible: false,
                ineligible_reason: Some(reason),
            })
        }
    }
}

fn item_library_section_id(item: &Value) -> Option<String> {
    if let Some(id) = value_as_string(item.get("librarySectionID")) {
        return Some(id);
    }
    value_as_string(item.get("librarySectionKey"))
        .and_then(|k| k.strip_prefix("/library/sections/").map(str::to_string))
}

fn parse_hubs_search_response(
    val: &Value,
    expected_section_id: Option<&str>,
) -> PlexSearchResultsDto {
    const MAX_RESULTS_PER_CATEGORY: usize = 25;

    let mut artists = Vec::new();
    let mut albums = Vec::new();
    let mut tracks = Vec::new();

    let mut seen_artist_keys = HashSet::new();
    let mut seen_artist_guids = HashSet::new();
    let mut seen_album_keys = HashSet::new();
    let mut seen_album_guids = HashSet::new();
    let mut seen_track_keys = HashSet::new();
    let mut seen_track_guids = HashSet::new();

    let Some(hubs) = val
        .get("MediaContainer")
        .and_then(|mc| mc.get("Hub"))
        .and_then(|v| v.as_array())
    else {
        return PlexSearchResultsDto {
            artists,
            albums,
            tracks,
        };
    };

    // P0 quirk: PMS returns actor/director/show/movie/place hubs even when `sectionId` is set,
    // and `/hubs/search` treats `sectionId` as a hint rather than a hard filter — so overlapping
    // music libraries (e.g. `Music` + `Non-classical`) return duplicates unless filtered here.
    for hub in hubs {
        let hub_type = hub.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let Some(items) = hub.get("Metadata").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in items {
            if let Some(expected) = expected_section_id {
                if let Some(actual) = item_library_section_id(item) {
                    if actual != expected {
                        continue;
                    }
                }
            }
            let raw_guid = value_as_string(item.get("guid"));
            match hub_type {
                "artist" => {
                    if artists.len() >= MAX_RESULTS_PER_CATEGORY {
                        continue;
                    }
                    if let Some(a) = parse_plex_artist_item(item) {
                        if !seen_artist_keys.insert(a.rating_key.clone()) {
                            continue;
                        }
                        if let Some(g) = raw_guid.as_ref() {
                            if !seen_artist_guids.insert(g.clone()) {
                                continue;
                            }
                        }
                        artists.push(a);
                    }
                }
                "album" => {
                    if albums.len() >= MAX_RESULTS_PER_CATEGORY {
                        continue;
                    }
                    if let Some(al) = parse_plex_album_item(item) {
                        if !seen_album_keys.insert(al.rating_key.clone()) {
                            continue;
                        }
                        if let Some(g) = raw_guid.as_ref() {
                            if !seen_album_guids.insert(g.clone()) {
                                continue;
                            }
                        }
                        albums.push(al);
                    }
                }
                "track" => {
                    if tracks.len() >= MAX_RESULTS_PER_CATEGORY {
                        continue;
                    }
                    if let Some(t) = parse_plex_track_item(item) {
                        if !seen_track_keys.insert(t.rating_key.clone()) {
                            continue;
                        }
                        if let Some(g) = raw_guid.as_ref() {
                            if !seen_track_guids.insert(g.clone()) {
                                continue;
                            }
                        }
                        tracks.push(t);
                    }
                }
                _ => {}
            }
        }
    }
    PlexSearchResultsDto {
        artists,
        albums,
        tracks,
    }
}

fn parse_artists_page(val: &Value, offset: usize) -> PlexPagedArtistsDto {
    let Some(mc) = val.get("MediaContainer") else {
        return PlexPagedArtistsDto {
            items: Vec::new(),
            total_size: 0,
            offset,
        };
    };
    let items: Vec<PlexArtistItemDto> = mc
        .get("Metadata")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(parse_plex_artist_item).collect())
        .unwrap_or_default();
    let total_size = mc
        .get("totalSize")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .unwrap_or(items.len());
    PlexPagedArtistsDto {
        items,
        total_size,
        offset,
    }
}

fn parse_albums(val: &Value) -> Vec<PlexAlbumItemDto> {
    val.get("MediaContainer")
        .and_then(|mc| mc.get("Metadata"))
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(parse_plex_album_item).collect())
        .unwrap_or_default()
}

fn merge_album_lists(
    primary: Vec<PlexAlbumItemDto>,
    fallback: Vec<PlexAlbumItemDto>,
) -> Vec<PlexAlbumItemDto> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(primary.len() + fallback.len());
    for album in primary.into_iter().chain(fallback) {
        if seen.insert(album.rating_key.clone()) {
            out.push(album);
        }
    }
    out
}

fn parse_tracks(val: &Value) -> Vec<PlexTrackItemDto> {
    val.get("MediaContainer")
        .and_then(|mc| mc.get("Metadata"))
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(parse_plex_track_item).collect())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// PlexManager (runtime state + HTTP client)
// ---------------------------------------------------------------------------

struct PlexRuntimeState {
    config: PlexConfig,
    servers: Vec<DiscoveredPlexServer>,
    active_base_url: Option<String>,
    connection_kind: Option<String>,
    relay_approval_required: bool,
    last_error: Option<String>,
    secrets_loaded: bool,
    secrets_cache: PlexSecretBundle,
}

pub struct PlexManager {
    secrets: Arc<dyn SecretStore>,
    config_file: PathBuf,
    api_client: Client,
    probe_client: Client,
    download_client: Client,
    state: Mutex<PlexRuntimeState>,
}

impl Default for PlexManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PlexManager {
    pub fn new() -> Self {
        let cfg_file = config_path();
        Self::with_dependencies(Arc::new(FileSecretStore::new(secrets_path())), cfg_file)
    }

    pub fn with_dependencies(secrets: Arc<dyn SecretStore>, config_file: PathBuf) -> Self {
        let config = load_config(&config_file);
        let api_client = Client::builder()
            .timeout(API_TIMEOUT)
            .build()
            .unwrap_or_else(|_| Client::new());
        let probe_client = Client::builder()
            .timeout(PROBE_TIMEOUT)
            .build()
            .unwrap_or_else(|_| Client::new());
        let download_client = Client::builder()
            .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            secrets,
            config_file,
            api_client,
            probe_client,
            download_client,
            state: Mutex::new(PlexRuntimeState {
                config,
                servers: Vec::new(),
                active_base_url: None,
                connection_kind: None,
                relay_approval_required: false,
                last_error: None,
                secrets_loaded: false,
                secrets_cache: PlexSecretBundle::default(),
            }),
        }
    }

    fn build_headers(&self, client_id: &str, token: Option<&str>) -> Result<HeaderMap, String> {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(
            "X-Plex-Client-Identifier",
            HeaderValue::from_str(client_id).map_err(|e| format!("Invalid client ID header: {e}"))?,
        );
        headers.insert("X-Plex-Product", HeaderValue::from_static(PLEX_PRODUCT));
        headers.insert("X-Plex-Version", HeaderValue::from_static(PLEX_VERSION));
        headers.insert("X-Plex-Platform", HeaderValue::from_static(PLEX_PLATFORM));
        headers.insert("X-Plex-Device", HeaderValue::from_static(PLEX_DEVICE));
        if let Some(tok) = token.filter(|s| !s.is_empty()) {
            headers.insert(
                "X-Plex-Token",
                HeaderValue::from_str(tok).map_err(|_| "Invalid Plex token header value".to_string())?,
            );
        }
        Ok(headers)
    }

    async fn send_with_503_retry(
        &self,
        client: &Client,
        method: Method,
        url: &str,
        client_id: &str,
        token: Option<&str>,
    ) -> Result<Response, String> {
        let headers = self.build_headers(client_id, token)?;
        for attempt in 0..=MAX_503_RETRIES {
            let resp = client
                .request(method.clone(), url)
                .headers(headers.clone())
                .send()
                .await
                .map_err(|e| format!("Plex request failed: {e}"))?;
            if resp.status() == StatusCode::SERVICE_UNAVAILABLE && attempt < MAX_503_RETRIES {
                let delay = resp
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .map(Duration::from_secs)
                    .unwrap_or_else(|| Duration::from_secs(1 + attempt as u64))
                    .min(MAX_503_DELAY);
                tokio::time::sleep(delay).await;
                continue;
            }
            return Ok(resp);
        }
        Err("Plex server remained unavailable (HTTP 503)".to_string())
    }

    async fn get_json(
        &self,
        url: &str,
        client_id: &str,
        token: Option<&str>,
    ) -> Result<Value, String> {
        let resp = self
            .send_with_503_retry(&self.api_client, Method::GET, url, client_id, token)
            .await?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err("Plex authentication expired or was revoked (HTTP 401). Please sign in again.".to_string());
        }
        if !status.is_success() {
            return Err(format!("Plex API returned HTTP {status}"));
        }
        resp.json::<Value>()
            .await
            .map_err(|e| format!("Failed to parse Plex JSON response: {e}"))
    }

    fn snapshot_state(&self) -> PlexConnectionStateDto {
        let guard = self.state.lock().expect("plex state mutex");
        let auth_status = match guard.config.auth_mode.as_str() {
            "pin" | "manual" => "signed-in",
            _ => "signed-out",
        };
        PlexConnectionStateDto {
            auth_status: auth_status.to_string(),
            account_name: guard.config.account_name.clone(),
            selected_server_id: guard.config.selected_server_id.clone(),
            selected_server_name: guard.config.selected_server_name.clone(),
            selected_library_id: guard.config.selected_library_id.clone(),
            custom_server_url: guard.config.custom_server_url.clone(),
            active_base_url: guard.active_base_url.clone(),
            connection_kind: guard.connection_kind.clone(),
            allow_relay: guard.config.allow_relay,
            relay_approval_required: guard.relay_approval_required,
            last_error: guard.last_error.clone(),
        }
    }

    fn current_client_id(&self) -> String {
        self.state
            .lock()
            .expect("plex state mutex")
            .config
            .client_identifier
            .clone()
    }

    fn ensure_secrets_loaded(&self) -> Result<PlexSecretBundle, String> {
        {
            let guard = self.state.lock().expect("plex state mutex");
            if guard.secrets_loaded {
                return Ok(guard.secrets_cache.clone());
            }
        }

        let mut bundle = if let Some(raw) = self.secrets.get(SECRETS_BUNDLE_KEY)? {
            serde_json::from_str::<PlexSecretBundle>(&raw).unwrap_or_default()
        } else {
            PlexSecretBundle::default()
        };

        // Never leave empty whitespace tokens in cache.
        if bundle
            .auth_token
            .as_deref()
            .map(|s| s.trim().is_empty())
            .unwrap_or(false)
        {
            bundle.auth_token = None;
        }
        if bundle
            .manual_token
            .as_deref()
            .map(|s| s.trim().is_empty())
            .unwrap_or(false)
        {
            bundle.manual_token = None;
        }

        let mut guard = self.state.lock().expect("plex state mutex");
        guard.secrets_cache = bundle.clone();
        guard.secrets_loaded = true;
        Ok(bundle)
    }

    fn update_secrets<F>(&self, mutate: F) -> Result<(), String>
    where
        F: FnOnce(&mut PlexSecretBundle),
    {
        let mut bundle = self.ensure_secrets_loaded()?;
        mutate(&mut bundle);
        let serialized = serde_json::to_string(&bundle)
            .map_err(|e| format!("Failed to serialize Plex secrets: {e}"))?;
        self.secrets.set(SECRETS_BUNDLE_KEY, &serialized)?;
        let mut guard = self.state.lock().expect("plex state mutex");
        guard.secrets_cache = bundle;
        guard.secrets_loaded = true;
        Ok(())
    }

    fn clear_secrets(&self) {
        {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.secrets_cache = PlexSecretBundle::default();
            guard.secrets_loaded = true;
        }
        let _ = self.secrets.delete(SECRETS_BUNDLE_KEY);
    }

    fn current_pms_context(&self) -> Result<(String, String, String, Option<String>), String> {
        let (client_id, base_url, auth_mode, server_id, library_id) = {
            let guard = self.state.lock().expect("plex state mutex");
            let base_url = guard
                .active_base_url
                .clone()
                .ok_or_else(|| "Not connected to a Plex server".to_string())?;
            (
                guard.config.client_identifier.clone(),
                base_url,
                guard.config.auth_mode.clone(),
                guard.config.selected_server_id.clone(),
                guard.config.selected_library_id.clone(),
            )
        };

        let secrets = self.ensure_secrets_loaded()?;
        let token = match auth_mode.as_str() {
            "manual" => secrets.manual_token,
            "pin" => {
                if let Some(sid) = server_id.as_deref() {
                    secrets
                        .server_tokens
                        .get(sid)
                        .cloned()
                        .or(secrets.auth_token)
                } else {
                    secrets.auth_token
                }
            }
            _ => None,
        }
        .ok_or_else(|| "Plex authentication token is missing. Please sign in again.".to_string())?;

        Ok((client_id, base_url, token, library_id))
    }

    async fn probe_identity(
        &self,
        candidate: CandidateConnection,
        client_id: &str,
        expected_machine_id: Option<&str>,
    ) -> Option<(CandidateConnection, String)> {
        let url = format!("{}/identity", candidate.url);
        let Ok(headers) = self.build_headers(client_id, None) else {
            return None;
        };
        let resp = self
            .probe_client
            .get(&url)
            .headers(headers)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body = resp.json::<Value>().await.ok()?;
        let machine_id = body
            .get("MediaContainer")
            .and_then(|mc| value_as_string(mc.get("machineIdentifier")))?;
        if let Some(expected) = expected_machine_id {
            if machine_id != expected {
                return None;
            }
        }
        Some((candidate, machine_id))
    }

    async fn refresh_resources(&self, auth_token: &str) -> Result<Vec<DiscoveredPlexServer>, String> {
        let client_id = self.current_client_id();
        let data = self
            .get_json(
                "https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1",
                &client_id,
                Some(auth_token),
            )
            .await?;
        let servers = parse_discovered_servers(&data);
        let new_tokens: Vec<(String, String)> = servers
            .iter()
            .filter_map(|srv| {
                srv.access_token
                    .as_ref()
                    .map(|tok| (srv.client_identifier.clone(), tok.clone()))
            })
            .collect();
        if !new_tokens.is_empty() {
            let _ = self.update_secrets(|bundle| {
                for (id, tok) in new_tokens {
                    bundle.server_tokens.insert(id, tok);
                }
            });
        }
        let mut guard = self.state.lock().expect("plex state mutex");
        guard.servers = servers.clone();
        Ok(servers)
    }

    async fn resolve_connection_and_library(&self) -> Result<PlexConnectionStateDto, String> {
        let (cfg, servers) = {
            let guard = self.state.lock().expect("plex state mutex");
            (guard.config.clone(), guard.servers.clone())
        };

        if cfg.auth_mode == "manual" {
            if self.ensure_secrets_loaded()?.manual_token.is_none() {
                let mut guard = self.state.lock().expect("plex state mutex");
                guard.config.auth_mode = "none".to_string();
                guard.active_base_url = None;
                guard.connection_kind = None;
                guard.last_error = Some(
                    "Plex credentials not found locally. Please sign in once to save your session."
                        .to_string(),
                );
                let _ = save_config(&self.config_file, &guard.config);
                return Ok(self.snapshot_state_locked(&guard));
            }
            let Some(custom_url) = cfg.custom_server_url.clone() else {
                let mut guard = self.state.lock().expect("plex state mutex");
                guard.last_error = Some("No manual Plex server URL configured.".to_string());
                return Ok(self.snapshot_state_locked(&guard));
            };
            let cand = CandidateConnection {
                url: custom_url.clone(),
                kind: "custom",
                priority: 0,
            };
            match self.probe_identity(cand, &cfg.client_identifier, None).await {
                Some((chosen, machine_id)) => {
                    let mut guard = self.state.lock().expect("plex state mutex");
                    guard.active_base_url = Some(chosen.url);
                    guard.connection_kind = Some(chosen.kind.to_string());
                    guard.relay_approval_required = false;
                    guard.last_error = None;
                    guard.config.selected_server_id = Some(machine_id);
                    let _ = save_config(&self.config_file, &guard.config);
                }
                None => {
                    let mut guard = self.state.lock().expect("plex state mutex");
                    guard.active_base_url = None;
                    guard.connection_kind = None;
                    guard.last_error = Some(format!("Could not reach Plex server at {custom_url}"));
                }
            }
            return Ok(self.snapshot_state());
        }

        if cfg.auth_mode != "pin" {
            return Ok(self.snapshot_state());
        }

        let auth_token = self.ensure_secrets_loaded()?.auth_token;
        let servers = if servers.is_empty() {
            if let Some(tok) = auth_token.as_deref() {
                match self.refresh_resources(tok).await {
                    Ok(list) => list,
                    Err(e) => {
                        let mut guard = self.state.lock().expect("plex state mutex");
                        guard.last_error = Some(e);
                        return Ok(self.snapshot_state_locked(&guard));
                    }
                }
            } else {
                let mut guard = self.state.lock().expect("plex state mutex");
                guard.config.auth_mode = "none".to_string();
                guard.last_error = Some(
                    "Plex credentials not found locally. Please sign in once to save your session."
                        .to_string(),
                );
                let _ = save_config(&self.config_file, &guard.config);
                return Ok(self.snapshot_state_locked(&guard));
            }
        } else {
            servers
        };

        if servers.is_empty() {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.active_base_url = None;
            guard.connection_kind = None;
            guard.last_error = Some("No Plex Media Servers found on this account.".to_string());
            return Ok(self.snapshot_state_locked(&guard));
        }

        let selected = cfg
            .selected_server_id
            .as_deref()
            .and_then(|id| servers.iter().find(|s| s.client_identifier == id))
            .or_else(|| servers.iter().find(|s| s.owned))
            .unwrap_or(&servers[0])
            .clone();

        let (candidates, has_blocked_relay) = build_candidate_connections(
            cfg.custom_server_url.as_deref(),
            &selected,
            cfg.allow_relay,
        );

        let probes = join_all(candidates.into_iter().map(|c| {
            self.probe_identity(c, &cfg.client_identifier, Some(&selected.client_identifier))
        }))
        .await;

        let winner = probes
            .into_iter()
            .flatten()
            .min_by_key(|(cand, _)| cand.priority);

        {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.config.selected_server_id = Some(selected.client_identifier.clone());
            guard.config.selected_server_name = Some(selected.name.clone());
            if let Some((chosen, _)) = winner {
                guard.active_base_url = Some(chosen.url);
                guard.connection_kind = Some(chosen.kind.to_string());
                guard.relay_approval_required = false;
                guard.last_error = None;
            } else {
                guard.active_base_url = None;
                guard.connection_kind = None;
                guard.relay_approval_required = has_blocked_relay && !cfg.allow_relay;
                guard.last_error = Some(if guard.relay_approval_required {
                    "Only Plex Relay is reachable. Approve Relay explicitly to connect (bandwidth is throttled).".to_string()
                } else {
                    format!("Could not reach Plex server '{}'.", selected.name)
                });
            }
            let _ = save_config(&self.config_file, &guard.config);
        }

        // Auto-select the first music library if none is selected yet.
        let need_lib = {
            let guard = self.state.lock().expect("plex state mutex");
            guard.active_base_url.is_some() && guard.config.selected_library_id.is_none()
        };
        if need_lib {
            if let Ok(libs) = self.list_music_libraries().await {
                if let Some(first) = libs.first() {
                    let mut guard = self.state.lock().expect("plex state mutex");
                    guard.config.selected_library_id = Some(first.section_id.clone());
                    let _ = save_config(&self.config_file, &guard.config);
                }
            }
        }

        Ok(self.snapshot_state())
    }

    fn snapshot_state_locked(&self, guard: &PlexRuntimeState) -> PlexConnectionStateDto {
        let auth_status = match guard.config.auth_mode.as_str() {
            "pin" | "manual" => "signed-in",
            _ => "signed-out",
        };
        PlexConnectionStateDto {
            auth_status: auth_status.to_string(),
            account_name: guard.config.account_name.clone(),
            selected_server_id: guard.config.selected_server_id.clone(),
            selected_server_name: guard.config.selected_server_name.clone(),
            selected_library_id: guard.config.selected_library_id.clone(),
            custom_server_url: guard.config.custom_server_url.clone(),
            active_base_url: guard.active_base_url.clone(),
            connection_kind: guard.connection_kind.clone(),
            allow_relay: guard.config.allow_relay,
            relay_approval_required: guard.relay_approval_required,
            last_error: guard.last_error.clone(),
        }
    }

    pub async fn get_connection_state(&self) -> Result<PlexConnectionStateDto, String> {
        let should_resolve = {
            let guard = self.state.lock().expect("plex state mutex");
            guard.config.auth_mode != "none" && guard.active_base_url.is_none()
        };
        if should_resolve {
            return self.resolve_connection_and_library().await;
        }
        Ok(self.snapshot_state())
    }

    pub async fn start_pin_auth(&self) -> Result<PlexPinAuthChallengeDto, String> {
        let client_id = self.current_client_id();
        let resp = self
            .send_with_503_retry(
                &self.api_client,
                Method::POST,
                "https://plex.tv/api/v2/pins?strong=true",
                &client_id,
                None,
            )
            .await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("Failed to create Plex sign-in PIN (HTTP {status})"));
        }
        let data = resp
            .json::<Value>()
            .await
            .map_err(|e| format!("Failed to parse Plex PIN response: {e}"))?;
        let pin_id = data
            .get("id")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| "Plex PIN response missing id".to_string())?;
        let code = data
            .get("code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Plex PIN response missing code".to_string())?
            .to_string();
        let expires_at = value_as_string(data.get("expiresAt"));

        let mut auth_url = Url::parse("https://app.plex.tv/auth")
            .map_err(|e| format!("Failed to build Plex auth URL: {e}"))?;
        let fragment = format!(
            "?clientID={}&code={}&context%5Bdevice%5D%5Bproduct%5D={}",
            urlencoding_component(&client_id),
            urlencoding_component(&code),
            urlencoding_component(PLEX_PRODUCT),
        );
        auth_url.set_fragment(Some(&fragment));
        let auth_url_str = auth_url.to_string();

        #[cfg(target_os = "macos")]
        {
            let _ = Command::new("/usr/bin/open").arg(&auth_url_str).spawn();
        }

        Ok(PlexPinAuthChallengeDto {
            pin_id,
            code,
            auth_url: auth_url_str,
            expires_at,
        })
    }

    pub async fn poll_pin_auth(&self, pin_id: u64) -> Result<PlexConnectionStateDto, String> {
        let client_id = self.current_client_id();
        let data = self
            .get_json(
                &format!("https://plex.tv/api/v2/pins/{pin_id}"),
                &client_id,
                None,
            )
            .await?;
        let Some(auth_token) = value_as_string(data.get("authToken")) else {
            let mut state = self.snapshot_state();
            state.auth_status = "pending-pin".to_string();
            return Ok(state);
        };

        self.update_secrets(|bundle| {
            bundle.auth_token = Some(auth_token.clone());
        })?;

        // Best-effort account name lookup.
        let account_name = self
            .get_json("https://plex.tv/api/v2/user", &client_id, Some(&auth_token))
            .await
            .ok()
            .and_then(|u| {
                value_as_string(u.get("username"))
                    .or_else(|| value_as_string(u.get("title")))
                    .or_else(|| value_as_string(u.get("email")))
            });

        {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.config.auth_mode = "pin".to_string();
            guard.config.account_name = account_name;
            guard.last_error = None;
            save_config(&self.config_file, &guard.config)?;
        }

        let _ = self.refresh_resources(&auth_token).await?;
        self.resolve_connection_and_library().await
    }

    pub async fn connect_manual(
        &self,
        server_url: &str,
        token: &str,
    ) -> Result<PlexConnectionStateDto, String> {
        let normalized_url = normalize_server_url(server_url)?;
        let trimmed_token = token.trim();
        if trimmed_token.is_empty() {
            return Err("X-Plex-Token cannot be empty".to_string());
        }
        let client_id = self.current_client_id();

        let id_data = self
            .get_json(&format!("{normalized_url}/identity"), &client_id, None)
            .await?;
        let machine_id = id_data
            .get("MediaContainer")
            .and_then(|mc| value_as_string(mc.get("machineIdentifier")))
            .ok_or_else(|| "Server /identity response missing machineIdentifier".to_string())?;

        // Validate token by listing music libraries.
        let sec_data = self
            .get_json(
                &format!("{normalized_url}/library/sections"),
                &client_id,
                Some(trimmed_token),
            )
            .await?;
        let libs = parse_library_sections(&sec_data);

        self.update_secrets(|bundle| {
            bundle.manual_token = Some(trimmed_token.to_string());
        })?;

        let mut guard = self.state.lock().expect("plex state mutex");
        guard.config.auth_mode = "manual".to_string();
        guard.config.account_name = None;
        guard.config.custom_server_url = Some(normalized_url.clone());
        guard.config.selected_server_id = Some(machine_id);
        guard.config.selected_server_name = Some(normalized_url.clone());
        guard.config.selected_library_id = libs.first().map(|l| l.section_id.clone());
        guard.active_base_url = Some(normalized_url);
        guard.connection_kind = Some("custom".to_string());
        guard.relay_approval_required = false;
        guard.last_error = None;
        save_config(&self.config_file, &guard.config)?;
        Ok(self.snapshot_state_locked(&guard))
    }

    pub fn disconnect(&self) -> Result<(), String> {
        self.clear_secrets();

        let mut guard = self.state.lock().expect("plex state mutex");
        let client_id = guard.config.client_identifier.clone();
        guard.config = PlexConfig {
            client_identifier: client_id,
            ..PlexConfig::default()
        };
        guard.servers.clear();
        guard.active_base_url = None;
        guard.connection_kind = None;
        guard.relay_approval_required = false;
        guard.last_error = None;
        save_config(&self.config_file, &guard.config)?;
        Ok(())
    }

    pub async fn list_servers(&self) -> Result<Vec<PlexServerSummaryDto>, String> {
        let servers = {
            let guard = self.state.lock().expect("plex state mutex");
            guard.servers.clone()
        };
        let servers = if servers.is_empty() {
            let auth_mode = self
                .state
                .lock()
                .expect("plex state mutex")
                .config
                .auth_mode
                .clone();
            if auth_mode == "pin" {
                if let Some(tok) = self.ensure_secrets_loaded()?.auth_token {
                    self.refresh_resources(&tok).await?
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        } else {
            servers
        };

        Ok(servers
            .into_iter()
            .map(|s| {
                let has_direct_connection = s.connections.iter().any(|c| !c.relay);
                let has_relay_connection = s.connections.iter().any(|c| c.relay);
                PlexServerSummaryDto {
                    client_identifier: s.client_identifier,
                    name: s.name,
                    owned: s.owned,
                    has_direct_connection,
                    has_relay_connection,
                }
            })
            .collect())
    }

    pub async fn select_server(&self, server_id: &str) -> Result<PlexConnectionStateDto, String> {
        {
            let mut guard = self.state.lock().expect("plex state mutex");
            let prev = guard.config.selected_server_id.clone();
            guard.config.selected_server_id = Some(server_id.to_string());
            if let Some(srv) = guard
                .servers
                .iter()
                .find(|s| s.client_identifier == server_id)
            {
                guard.config.selected_server_name = Some(srv.name.clone());
            }
            if prev.as_deref() != Some(server_id) {
                guard.config.selected_library_id = None;
            }
            guard.active_base_url = None;
            guard.connection_kind = None;
            save_config(&self.config_file, &guard.config)?;
        }
        self.resolve_connection_and_library().await
    }

    pub async fn set_custom_server_url(
        &self,
        url: Option<&str>,
    ) -> Result<PlexConnectionStateDto, String> {
        let normalized = match url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(normalize_server_url(raw)?),
            None => None,
        };
        {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.config.custom_server_url = normalized;
            guard.active_base_url = None;
            guard.connection_kind = None;
            save_config(&self.config_file, &guard.config)?;
        }
        self.resolve_connection_and_library().await
    }

    pub async fn set_allow_relay(&self, allow: bool) -> Result<PlexConnectionStateDto, String> {
        {
            let mut guard = self.state.lock().expect("plex state mutex");
            guard.config.allow_relay = allow;
            guard.active_base_url = None;
            guard.connection_kind = None;
            save_config(&self.config_file, &guard.config)?;
        }
        self.resolve_connection_and_library().await
    }

    pub async fn list_music_libraries(&self) -> Result<Vec<PlexLibrarySectionDto>, String> {
        let (client_id, base_url, token, _) = self.current_pms_context()?;
        let data = self
            .get_json(&format!("{base_url}/library/sections"), &client_id, Some(&token))
            .await?;
        Ok(parse_library_sections(&data))
    }

    pub async fn select_library(&self, section_id: &str) -> Result<PlexConnectionStateDto, String> {
        let trimmed = section_id.trim();
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Invalid Plex library sectionId: {section_id:?}"));
        }
        let mut guard = self.state.lock().expect("plex state mutex");
        guard.config.selected_library_id = Some(trimmed.to_string());
        save_config(&self.config_file, &guard.config)?;
        Ok(self.snapshot_state_locked(&guard))
    }

    pub async fn search(&self, query: &str) -> Result<PlexSearchResultsDto, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(PlexSearchResultsDto {
                artists: Vec::new(),
                albums: Vec::new(),
                tracks: Vec::new(),
            });
        }
        let (client_id, base_url, token, lib_id) = self.current_pms_context()?;
        let section_id = lib_id.ok_or_else(|| "Select a Plex music library first".to_string())?;
        let mut url = Url::parse(&format!("{base_url}/hubs/search"))
            .map_err(|e| format!("Invalid search URL: {e}"))?;
        url.query_pairs_mut()
            .append_pair("query", trimmed)
            .append_pair("sectionId", &section_id)
            .append_pair("limit", "50");
        let data = self.get_json(url.as_str(), &client_id, Some(&token)).await?;
        Ok(parse_hubs_search_response(&data, Some(&section_id)))
    }

    pub async fn list_artists(
        &self,
        offset: usize,
        limit: usize,
        filter: Option<&str>,
    ) -> Result<PlexPagedArtistsDto, String> {
        let (client_id, base_url, token, lib_id) = self.current_pms_context()?;
        let section_id = lib_id.ok_or_else(|| "Select a Plex music library first".to_string())?;
        let clamped_limit = limit.clamp(1, 200);
        let mut url = Url::parse(&format!("{base_url}/library/sections/{section_id}/all"))
            .map_err(|e| format!("Invalid artists URL: {e}"))?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("type", "8");
            q.append_pair("X-Plex-Container-Start", &offset.to_string());
            q.append_pair("X-Plex-Container-Size", &clamped_limit.to_string());
            if let Some(f) = filter.map(str::trim).filter(|s| !s.is_empty()) {
                q.append_pair("title", f);
            }
        }
        let data = self.get_json(url.as_str(), &client_id, Some(&token)).await?;
        Ok(parse_artists_page(&data, offset))
    }

    pub async fn list_artist_albums(
        &self,
        artist_rating_key: &str,
    ) -> Result<Vec<PlexAlbumItemDto>, String> {
        let key = validate_rating_key(artist_rating_key)?;
        let (client_id, base_url, token, lib_id) = self.current_pms_context()?;
        let children_url = format!("{base_url}/library/metadata/{key}/children");

        // `/children` omits non-studio release groups (Live, Compilations, Singles, EPs) on modern
        // Plex servers, while `/library/sections/{id}/all?type=9&artist.id={key}` returns them.
        // Query both concurrently and merge deduplicated by `ratingKey`.
        if let Some(section_id) = lib_id {
            let mut section_url =
                Url::parse(&format!("{base_url}/library/sections/{section_id}/all"))
                    .map_err(|e| format!("Invalid albums URL: {e}"))?;
            section_url
                .query_pairs_mut()
                .append_pair("type", "9")
                .append_pair("artist.id", key);

            let (sec_res, child_res) = tokio::join!(
                self.get_json(section_url.as_str(), &client_id, Some(&token)),
                self.get_json(&children_url, &client_id, Some(&token)),
            );

            match (sec_res, child_res) {
                (Ok(sec_data), Ok(child_data)) => {
                    Ok(merge_album_lists(parse_albums(&sec_data), parse_albums(&child_data)))
                }
                (Ok(sec_data), Err(_)) => Ok(parse_albums(&sec_data)),
                (Err(_), Ok(child_data)) => Ok(parse_albums(&child_data)),
                (Err(e), Err(_)) => Err(e),
            }
        } else {
            let data = self
                .get_json(&children_url, &client_id, Some(&token))
                .await?;
            Ok(parse_albums(&data))
        }
    }

    pub async fn list_album_tracks(
        &self,
        album_rating_key: &str,
    ) -> Result<Vec<PlexTrackItemDto>, String> {
        let key = validate_rating_key(album_rating_key)?;
        let (client_id, base_url, token, _) = self.current_pms_context()?;
        let url = format!("{base_url}/library/metadata/{key}/children");
        let data = self.get_json(&url, &client_id, Some(&token)).await?;
        Ok(parse_tracks(&data))
    }

    async fn fetch_thumb_bytes(&self, thumb_path: &str) -> Result<Option<(String, Vec<u8>)>, String> {
        let trimmed = thumb_path.trim();
        if !trimmed.starts_with('/') || trimmed.contains("..") {
            return Err(format!("Invalid Plex thumbnail path: {thumb_path:?}"));
        }
        let (client_id, base_url, token, _) = self.current_pms_context()?;
        let mut url = Url::parse(&format!("{base_url}/photo/:/transcode"))
            .map_err(|e| format!("Invalid thumb URL: {e}"))?;
        url.query_pairs_mut()
            .append_pair("width", "160")
            .append_pair("height", "160")
            .append_pair("minSize", "1")
            .append_pair("upscale", "1")
            .append_pair("url", trimmed);
        let resp = self
            .send_with_503_retry(
                &self.api_client,
                Method::GET,
                url.as_str(),
                &client_id,
                Some(&token),
            )
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(format!("Plex thumbnail request failed (HTTP {})", resp.status()));
        }
        let mime = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(';').next().unwrap_or("image/jpeg").trim().to_string())
            .unwrap_or_else(|| "image/jpeg".to_string());
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading thumbnail bytes: {e}"))?;
        Ok(Some((mime, bytes.to_vec())))
    }

    pub async fn get_thumb_data_url(&self, thumb_path: &str) -> Result<Option<String>, String> {
        let Some((mime, bytes)) = self.fetch_thumb_bytes(thumb_path).await? else {
            return Ok(None);
        };
        let encoded = BASE64_STANDARD.encode(&bytes);
        Ok(Some(format!("data:{mime};base64,{encoded}")))
    }

    pub async fn import_track(
        &self,
        app: &AppHandle,
        rating_key: &str,
    ) -> Result<Value, String> {
        let key = validate_rating_key(rating_key)?;
        let (client_id, base_url, token, _) = self.current_pms_context()?;
        let server_machine_id = self
            .state
            .lock()
            .expect("plex state mutex")
            .config
            .selected_server_id
            .clone()
            .unwrap_or_else(|| "unknown".to_string());

        let meta_url = format!("{base_url}/library/metadata/{key}");
        let meta_json = self.get_json(&meta_url, &client_id, Some(&token)).await?;
        let raw_track = meta_json
            .get("MediaContainer")
            .and_then(|mc| mc.get("Metadata"))
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .ok_or_else(|| format!("Plex track {key} not found"))?;

        let medias = raw_track
            .get("Media")
            .and_then(|v| v.as_array())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let selected = select_best_simple_media(medias)?;

        let title = value_as_string(raw_track.get("title")).unwrap_or_else(|| key.to_string());
        let artist = value_as_string(raw_track.get("originalTitle"))
            .or_else(|| value_as_string(raw_track.get("grandparentTitle")))
            .unwrap_or_else(|| "Unknown Artist".to_string());
        let album = value_as_string(raw_track.get("parentTitle")).unwrap_or_default();
        let parent_rating_key = value_as_string(raw_track.get("parentRatingKey"));
        let guid = value_as_string(raw_track.get("guid"));
        let thumb_path = value_as_string(raw_track.get("thumb"))
            .or_else(|| value_as_string(raw_track.get("parentThumb")));

        let raw_dl_url = format!("{base_url}{}", selected.part_key);
        let mut resp = self
            .send_with_503_retry(
                &self.download_client,
                Method::GET,
                &raw_dl_url,
                &client_id,
                Some(&token),
            )
            .await?;

        // Try raw Part.key first; fall back to `?download=1` only on HTTP 403.
        if resp.status() == StatusCode::FORBIDDEN {
            let sep = if raw_dl_url.contains('?') { '&' } else { '?' };
            let dl1_url = format!("{raw_dl_url}{sep}download=1");
            resp = self
                .send_with_503_retry(
                    &self.download_client,
                    Method::GET,
                    &dl1_url,
                    &client_id,
                    Some(&token),
                )
                .await?;
        }

        match resp.status() {
            StatusCode::OK => {}
            StatusCode::NOT_FOUND => {
                return Err(
                    "File not found on Plex server (library may need a scan)".to_string(),
                );
            }
            StatusCode::UNAUTHORIZED => {
                return Err(
                    "Plex authentication expired or was revoked (HTTP 401). Please sign in again."
                        .to_string(),
                );
            }
            other => {
                return Err(format!("Plex download failed (HTTP {other})"));
            }
        }

        // P0 quirk: MP3 HTTP Content-Length can differ from PMS `Part.size`; trust HTTP Content-Length.
        let total_bytes = resp
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());

        let tracks_root = resolve_tracks_root();
        let tmp_dir = tracks_root.join(".tmp");
        fs::create_dir_all(&tmp_dir)
            .map_err(|e| format!("Failed to create temp dir {}: {e}", tmp_dir.display()))?;
        let tmp_path = tmp_dir.join(format!("plex-{}.{}", next_temp_suffix(), selected.ext));

        let job_id = next_job_id(&format!("plex-{key}"), "download-source");
        emit_job(
            Some(app),
            &ExtractionJobEventDto {
                job_id: job_id.clone(),
                track_id: format!("plex-{key}"),
                stage: "download-source".to_string(),
                status: "running".to_string(),
                progress01: 0.0,
                message: format!("Downloading {title} from Plex…"),
                error: None,
            },
        );

        let stream_res = async {
            let mut file = File::create(&tmp_path)
                .map_err(|e| format!("Failed to create temp download {}: {e}", tmp_path.display()))?;
            let mut hasher = Sha256::new();
            let mut downloaded: u64 = 0;
            let mut last_emit_at = Instant::now();
            let mut last_emit_bytes: u64 = 0;
            let mut stream = resp.bytes_stream();

            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| format!("Download interrupted: {e}"))?;
                file.write_all(&chunk)
                    .map_err(|e| format!("Failed writing download chunk: {e}"))?;
                hasher.update(&chunk);
                downloaded += chunk.len() as u64;

                let should_emit = last_emit_at.elapsed() >= PROGRESS_THROTTLE_INTERVAL
                    || downloaded.saturating_sub(last_emit_bytes) >= PROGRESS_THROTTLE_BYTES;
                if should_emit {
                    let progress01 = total_bytes
                        .filter(|&t| t > 0)
                        .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 0.99))
                        .unwrap_or(0.0);
                    emit_job(
                        Some(app),
                        &ExtractionJobEventDto {
                            job_id: job_id.clone(),
                            track_id: format!("plex-{key}"),
                            stage: "download-source".to_string(),
                            status: "running".to_string(),
                            progress01,
                            message: format!(
                                "Downloading {title} ({:.1} MB)…",
                                downloaded as f64 / (1024.0 * 1024.0)
                            ),
                            error: None,
                        },
                    );
                    last_emit_at = Instant::now();
                    last_emit_bytes = downloaded;
                }
            }
            file.sync_all()
                .map_err(|e| format!("Failed syncing downloaded file: {e}"))?;
            if downloaded == 0 {
                return Err("Downloaded file was empty (0 bytes)".to_string());
            }
            Ok::<(String, u64), String>((hasher.finalize_hex(), downloaded))
        }
        .await;

        let (source_hash, downloaded_bytes) = match stream_res {
            Ok(pair) => pair,
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                emit_job(
                    Some(app),
                    &ExtractionJobEventDto {
                        job_id,
                        track_id: format!("plex-{key}"),
                        stage: "download-source".to_string(),
                        status: "error".to_string(),
                        progress01: 0.0,
                        message: "Download failed".to_string(),
                        error: Some(err.clone()),
                    },
                );
                return Err(err);
            }
        };

        let track_id = derive_track_id(&source_hash);
        let bundle_dir = tracks_root.join(&track_id);
        fs::create_dir_all(&bundle_dir)
            .map_err(|e| format!("Failed to create bundle dir {}: {e}", bundle_dir.display()))?;
        let cached_source_path = bundle_dir.join(format!("source.{}", selected.ext));
        if !cached_source_path.exists() {
            fs::rename(&tmp_path, &cached_source_path).map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!(
                    "Failed moving download to {}: {e}",
                    cached_source_path.display()
                )
            })?;
        } else {
            let _ = fs::remove_file(&tmp_path);
        }

        emit_job(
            Some(app),
            &ExtractionJobEventDto {
                job_id,
                track_id: track_id.clone(),
                stage: "download-source".to_string(),
                status: "complete".to_string(),
                progress01: 1.0,
                message: "Download complete".to_string(),
                error: None,
            },
        );

        // Best-effort cache resized artwork thumbnail locally.
        if let Some(tp) = thumb_path.as_deref() {
            let thumb_dest = bundle_dir.join("thumb.jpg");
            if !thumb_dest.exists() {
                if let Ok(Some((_, bytes))) = self.fetch_thumb_bytes(tp).await {
                    let _ = atomic_write_bytes(&thumb_dest, &bytes);
                }
            }
        }

        let mut plex_source_meta = json!({
            "serverMachineId": server_machine_id,
            "ratingKey": key,
            "partId": selected.part_id,
            "partSizeBytes": downloaded_bytes,
            "audioCodec": selected.audio_codec,
            "container": selected.container,
            "importedAt": utc_now_iso(),
        });
        if let Some(g) = guid.as_deref() {
            plex_source_meta["guid"] = json!(g);
        }
        if let Some(pk) = parent_rating_key.as_deref() {
            plex_source_meta["parentRatingKey"] = json!(pk);
        }

        let app_clone = app.clone();
        let track_id_clone = track_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            track_library::import_plex_downloaded_file(
                &app_clone,
                &track_id_clone,
                &cached_source_path,
                &source_hash,
                &title,
                &artist,
                &album,
                plex_source_meta,
            )
        })
        .await
        .map_err(|e| format!("plex import extraction task failed: {e}"))?
    }

    pub async fn open_album_in_web(
        &self,
        track_id: Option<&str>,
        server_machine_id: &str,
        rating_key: &str,
        parent_rating_key: Option<&str>,
    ) -> Result<String, String> {
        let server_id = server_machine_id.trim();
        let track_key = rating_key.trim();
        let mut target_key = parent_rating_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        if target_key.is_none() && !track_key.is_empty() {
            let needs_resolve = {
                let guard = self.state.lock().expect("plex state mutex");
                guard.active_base_url.is_none() && guard.config.auth_mode != "none"
            };
            if needs_resolve {
                let _ = self.resolve_connection_and_library().await;
            }
            if let Ok((client_id, base_url, token, _)) = self.current_pms_context() {
                let meta_url = format!("{base_url}/library/metadata/{track_key}");
                if let Ok(meta_json) = self.get_json(&meta_url, &client_id, Some(&token)).await {
                    let resolved = meta_json
                        .get("MediaContainer")
                        .and_then(|mc| mc.get("Metadata"))
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|raw| value_as_string(raw.get("parentRatingKey")));
                    if let Some(pk) = resolved {
                        if let Some(tid) = track_id.map(str::trim).filter(|s| !s.is_empty()) {
                            let _ = backfill_manifest_parent_rating_key(
                                &resolve_tracks_root(),
                                tid,
                                &pk,
                            );
                        }
                        target_key = Some(pk);
                    }
                }
            }
        }

        let final_key = target_key.unwrap_or_else(|| track_key.to_string());
        let manual_base_url = {
            let guard = self.state.lock().expect("plex state mutex");
            if guard.config.auth_mode == "manual" {
                guard
                    .active_base_url
                    .clone()
                    .or_else(|| guard.config.custom_server_url.clone())
            } else {
                None
            }
        };

        let url = build_plex_web_details_url(server_id, &final_key, manual_base_url.as_deref())?;

        #[cfg(target_os = "macos")]
        {
            Command::new("/usr/bin/open")
                .arg(&url)
                .spawn()
                .map_err(|e| format!("Failed to open Plex Web URL: {e}"))?;
        }

        Ok(url)
    }
}

fn build_plex_web_details_url(
    server_machine_id: &str,
    metadata_key: &str,
    manual_base_url: Option<&str>,
) -> Result<String, String> {
    let server_id = server_machine_id.trim();
    let key = metadata_key.trim();
    if server_id.is_empty() {
        return Err("Missing Plex server ID".to_string());
    }
    if key.is_empty() {
        return Err("Missing Plex metadata key".to_string());
    }

    let encoded_server = urlencoding_component(server_id);
    let encoded_meta_path = urlencoding_component(&format!("/library/metadata/{key}"));
    let url = match manual_base_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => {
            let trimmed = base.trim_end_matches('/');
            format!("{trimmed}/web/index.html#!/server/{encoded_server}/details?key={encoded_meta_path}")
        }
        None => format!(
            "https://app.plex.tv/desktop/#!/server/{encoded_server}/details?key={encoded_meta_path}"
        ),
    };

    let parsed = Url::parse(&url).map_err(|e| format!("Invalid Plex Web URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Unsupported Plex Web URL scheme".to_string());
    }
    Ok(url)
}

fn backfill_manifest_parent_rating_key(
    tracks_root: &Path,
    track_id: &str,
    parent_rating_key: &str,
) -> Result<(), String> {
    track_library::validate_track_id(track_id)?;
    let pk = parent_rating_key.trim();
    if pk.is_empty() {
        return Ok(());
    }
    let manifest_path = tracks_root.join(track_id).join("manifest.json");
    let Some(mut manifest) = read_json_file(&manifest_path)? else {
        return Ok(());
    };
    let should_write = manifest
        .get("plexSource")
        .and_then(|v| v.as_object())
        .map(|src| {
            src.get("parentRatingKey")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
        })
        .unwrap_or(false);
    if should_write {
        if let Some(src) = manifest
            .get_mut("plexSource")
            .and_then(|v| v.as_object_mut())
        {
            src.insert("parentRatingKey".to_string(), json!(pk));
            atomic_write_json(&manifest_path, &manifest)?;
        }
    }
    Ok(())
}

fn urlencoding_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

// ---------------------------------------------------------------------------
// Unit tests (pure helpers + config/secret-store isolation)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct InMemorySecretStore {
        map: Mutex<HashMap<String, String>>,
        get_calls: AtomicUsize,
    }

    impl InMemorySecretStore {
        fn new() -> Self {
            Self {
                map: Mutex::new(HashMap::new()),
                get_calls: AtomicUsize::new(0),
            }
        }

        fn get_call_count(&self) -> usize {
            self.get_calls.load(Ordering::Relaxed)
        }
    }

    impl SecretStore for InMemorySecretStore {
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            self.get_calls.fetch_add(1, Ordering::Relaxed);
            Ok(self.map.lock().expect("lock").get(key).cloned())
        }

        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            self.map
                .lock()
                .expect("lock")
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), String> {
            self.map.lock().expect("lock").remove(key);
            Ok(())
        }
    }

    #[test]
    fn normalize_server_url_validates_scheme_and_strips_trailing_slash() {
        assert_eq!(
            normalize_server_url("http://100.87.53.20:32400/").unwrap(),
            "http://100.87.53.20:32400"
        );
        assert_eq!(
            normalize_server_url("  https://gen10.tailnet.ts.net:32400///  ").unwrap(),
            "https://gen10.tailnet.ts.net:32400"
        );
        assert!(normalize_server_url("").is_err());
        assert!(normalize_server_url("ftp://gen10:32400").is_err());
        assert!(normalize_server_url("http://user:pass@gen10:32400").is_err());
        assert!(normalize_server_url("http://gen10:32400?foo=bar").is_err());
    }

    #[test]
    fn build_candidate_connections_enforces_priority_plex_direct_fallback_and_relay_gate() {
        let srv = DiscoveredPlexServer {
            client_identifier: "srv-1".to_string(),
            name: "Home".to_string(),
            owned: true,
            access_token: None,
            connections: vec![
                DiscoveredConnection {
                    uri: "https://relay.plex.tv:443".to_string(),
                    address: None,
                    port: None,
                    local: false,
                    relay: true,
                },
                DiscoveredConnection {
                    uri: "https://wan.example.com:32400".to_string(),
                    address: None,
                    port: None,
                    local: false,
                    relay: false,
                },
                DiscoveredConnection {
                    uri: "https://10-0-2-146.hash.plex.direct:32400".to_string(),
                    address: Some("10.0.2.146".to_string()),
                    port: Some(32400),
                    local: true,
                    relay: false,
                },
            ],
        };

        let (blocked, has_blocked_relay) =
            build_candidate_connections(Some("http://100.87.53.20:32400/"), &srv, false);
        assert!(has_blocked_relay);
        let urls: Vec<(&str, &str)> = blocked
            .iter()
            .map(|c| (c.kind, c.url.as_str()))
            .collect();
        assert_eq!(
            urls,
            vec![
                ("custom", "http://100.87.53.20:32400"),
                ("local", "https://10-0-2-146.hash.plex.direct:32400"),
                ("local", "http://10.0.2.146:32400"),
                ("remote", "https://wan.example.com:32400"),
            ]
        );

        let (allowed, has_blocked_relay_after) =
            build_candidate_connections(None, &srv, true);
        assert!(!has_blocked_relay_after);
        assert_eq!(allowed.last().map(|c| c.kind), Some("relay"));
    }

    #[test]
    fn select_best_simple_media_enforces_p0_codec_container_guard_and_ranking() {
        let flac = json!({
            "audioCodec": "flac", "container": "flac", "audioChannels": 2, "bitrate": 900,
            "Part": [{ "id": 1, "key": "/library/parts/1/file.flac", "size": 20000,
                "Stream": [{ "streamType": 2, "samplingRate": 44100 }] }]
        });
        let wav = json!({
            "audioCodec": "pcm", "container": "wav", "audioChannels": 2, "bitrate": 1411,
            "Part": [{ "id": 2, "key": "/library/parts/2/file.wav", "size": 30000 }]
        });
        let aac = json!({
            "audioCodec": "aac", "container": "mp4", "audioChannels": 2, "bitrate": 256,
            "Part": [{ "id": 3, "key": "/library/parts/3/file.m4a", "size": 5000 }]
        });
        let mp3 = json!({
            "audioCodec": "mp3", "container": "mp3", "audioChannels": 2, "bitrate": 320,
            "Part": [{ "id": 4, "key": "/library/parts/4/file.mp3", "size": 6000 }]
        });
        let aiff = json!({
            "audioCodec": "pcm", "container": "aiff", "audioChannels": 2,
            "Part": [{ "id": 5, "key": "/library/parts/5/file.aiff", "size": 30000 }]
        });
        let alac = json!({
            "audioCodec": "alac", "container": "mp4", "audioChannels": 2,
            "Part": [{ "id": 6, "key": "/library/parts/6/file.m4a", "size": 15000 }]
        });
        let ogg = json!({
            "audioCodec": "vorbis", "container": "ogg", "audioChannels": 2,
            "Part": [{ "id": 7, "key": "/library/parts/7/file.ogg", "size": 5000 }]
        });
        let multipart = json!({
            "audioCodec": "flac", "container": "flac", "audioChannels": 2,
            "Part": [
                { "id": 8, "key": "/library/parts/8/a.flac" },
                { "id": 9, "key": "/library/parts/9/b.flac" }
            ]
        });
        let surround = json!({
            "audioCodec": "flac", "container": "flac", "audioChannels": 6,
            "Part": [{ "id": 10, "key": "/library/parts/10/s.flac" }]
        });

        assert!(evaluate_media_eligibility(&flac).is_ok());
        assert!(evaluate_media_eligibility(&wav).is_ok());
        assert!(evaluate_media_eligibility(&aac).is_ok());
        assert!(evaluate_media_eligibility(&mp3).is_ok());
        assert!(evaluate_media_eligibility(&aiff)
            .unwrap_err()
            .contains("pcm/aiff"));
        assert!(evaluate_media_eligibility(&alac)
            .unwrap_err()
            .contains("alac/mp4"));
        assert!(evaluate_media_eligibility(&ogg)
            .unwrap_err()
            .contains("vorbis/ogg"));
        assert!(evaluate_media_eligibility(&multipart)
            .unwrap_err()
            .contains("Multi-part"));
        assert!(evaluate_media_eligibility(&surround)
            .unwrap_err()
            .contains("6 ch"));

        let chosen = select_best_simple_media(&[mp3, aiff, flac]).unwrap();
        assert_eq!(chosen.audio_codec, "flac");
        assert_eq!(chosen.ext, "flac");
        assert_eq!(chosen.sampling_rate, Some(44100));
    }

    #[test]
    fn parse_track_prefers_original_title_and_converts_duration_ms() {
        let raw = json!({
            "ratingKey": "9521",
            "guid": "plex://track/abc",
            "title": "It's Only Love",
            "grandparentTitle": "Bryan Adams",
            "originalTitle": "Bryan Adams with Tina Turner",
            "parentTitle": "Anthology",
            "index": 3,
            "duration": 195500,
            "parentThumb": "/library/metadata/9520/thumb/1",
            "Media": [{
                "audioCodec": "flac", "container": "flac", "audioChannels": 2,
                "Part": [{ "id": 1, "key": "/library/parts/1/file.flac", "size": 12345 }]
            }]
        });
        let item = parse_plex_track_item(&raw).expect("track item");
        assert_eq!(item.artist, "Bryan Adams with Tina Turner");
        assert_eq!(item.album, "Anthology");
        assert!((item.duration_sec - 195.5).abs() < 1e-6);
        assert_eq!(item.track_number, Some(3));
        assert_eq!(item.sampling_rate, None);
        assert_eq!(
            item.thumb_path.as_deref(),
            Some("/library/metadata/9520/thumb/1")
        );
        assert!(item.eligible);
    }

    #[test]
    fn parse_hubs_search_filters_out_non_music_hubs() {
        let payload = json!({
            "MediaContainer": {
                "Hub": [
                    { "type": "actor", "Metadata": [{ "ratingKey": "1", "title": "Actor X" }] },
                    { "type": "show", "Metadata": [{ "ratingKey": "2", "title": "Show Y" }] },
                    { "type": "movie", "Metadata": [{ "ratingKey": "3", "title": "Movie Z" }] },
                    { "type": "artist", "Metadata": [{ "ratingKey": "10", "title": "Miles Davis" }] },
                    { "type": "album", "Metadata": [{ "ratingKey": "20", "title": "Kind of Blue", "parentTitle": "Miles Davis", "year": 1959 }] },
                    { "type": "track", "Metadata": [{ "ratingKey": "30", "title": "So What", "grandparentTitle": "Miles Davis", "parentTitle": "Kind of Blue", "duration": 562000, "Media": [{ "audioCodec": "flac", "container": "flac", "audioChannels": 2, "Part": [{ "id": 1, "key": "/library/parts/1/s.flac" }] }] }] }
                ]
            }
        });
        let res = parse_hubs_search_response(&payload, Some("10"));
        assert_eq!(res.artists.len(), 1);
        assert_eq!(res.albums.len(), 1);
        assert_eq!(res.tracks.len(), 1);
        assert_eq!(res.artists[0].title, "Miles Davis");
        assert_eq!(res.albums[0].year, Some(1959));
        assert_eq!(res.tracks[0].title, "So What");
    }

    #[test]
    fn parse_hubs_search_filters_other_sections_and_dedups_by_key_and_guid() {
        let payload = json!({
            "MediaContainer": {
                "Hub": [
                    {
                        "type": "artist",
                        "Metadata": [
                            { "ratingKey": "101", "guid": "plex://artist/jm", "title": "Joshua Milo", "librarySectionID": 10 },
                            { "ratingKey": "201", "guid": "plex://artist/jm", "title": "Joshua Milo", "librarySectionID": 14 },
                            { "ratingKey": "101", "guid": "plex://artist/jm", "title": "Joshua Milo", "librarySectionID": 10 },
                            { "ratingKey": "102", "guid": "plex://artist/jm", "title": "Joshua Milo", "librarySectionKey": "/library/sections/10" }
                        ]
                    },
                    {
                        "type": "album",
                        "Metadata": [
                            { "ratingKey": "301", "guid": "plex://album/live", "title": "LIVE 2022", "parentTitle": "Joshua Milo", "librarySectionID": 10 },
                            { "ratingKey": "401", "guid": "plex://album/live", "title": "LIVE 2022", "parentTitle": "Joshua Milo", "librarySectionID": 14 }
                        ]
                    },
                    {
                        "type": "track",
                        "Metadata": [
                            { "ratingKey": "501", "guid": "plex://track/qb", "title": "Queen Bee", "grandparentTitle": "Joshua Milo", "parentTitle": "LIVE 2022", "duration": 630000, "librarySectionID": 10, "Media": [{ "audioCodec": "flac", "container": "flac", "audioChannels": 2, "Part": [{ "id": 1, "key": "/library/parts/1/q.flac" }] }] },
                            { "ratingKey": "601", "guid": "plex://track/qb", "title": "Queen Bee", "grandparentTitle": "Joshua Milo", "parentTitle": "LIVE 2022", "duration": 630000, "librarySectionID": 14, "Media": [{ "audioCodec": "flac", "container": "flac", "audioChannels": 2, "Part": [{ "id": 2, "key": "/library/parts/2/q.flac" }] }] }
                        ]
                    }
                ]
            }
        });
        let res = parse_hubs_search_response(&payload, Some("10"));
        assert_eq!(res.artists.len(), 1);
        assert_eq!(res.artists[0].rating_key, "101");
        assert_eq!(res.albums.len(), 1);
        assert_eq!(res.albums[0].rating_key, "301");
        assert_eq!(res.tracks.len(), 1);
        assert_eq!(res.tracks[0].rating_key, "501");
    }

    #[test]
    fn merge_album_lists_combines_live_compilations_and_studio_without_dupes() {
        let section_albums = vec![
            PlexAlbumItemDto {
                rating_key: "1".to_string(),
                title: "LIVE 2022".to_string(),
                artist_title: "Joshua Milo".to_string(),
                year: Some(2022),
                thumb_path: None,
            },
            PlexAlbumItemDto {
                rating_key: "2".to_string(),
                title: "Anthology".to_string(),
                artist_title: "Bryan Adams".to_string(),
                year: Some(2005),
                thumb_path: None,
            },
        ];
        let children_albums = vec![
            PlexAlbumItemDto {
                rating_key: "2".to_string(),
                title: "Anthology".to_string(),
                artist_title: "Bryan Adams".to_string(),
                year: Some(2005),
                thumb_path: None,
            },
            PlexAlbumItemDto {
                rating_key: "3".to_string(),
                title: "Studio Album".to_string(),
                artist_title: "Joshua Milo".to_string(),
                year: Some(2024),
                thumb_path: None,
            },
        ];
        let merged = merge_album_lists(section_albums, children_albums);
        let keys: Vec<&str> = merged.iter().map(|a| a.rating_key.as_str()).collect();
        assert_eq!(keys, vec!["1", "2", "3"]);
    }

    #[test]
    fn parse_library_sections_keeps_only_music_sections() {
        let payload = json!({
            "MediaContainer": {
                "Directory": [
                    { "key": "1", "type": "movie", "title": "Movies" },
                    { "key": "10", "type": "artist", "title": "Music" },
                    { "key": "2", "type": "show", "title": "TV" },
                    { "key": "13", "type": "artist", "title": "Classical" }
                ]
            }
        });
        let sections = parse_library_sections(&payload);
        assert_eq!(
            sections,
            vec![
                PlexLibrarySectionDto {
                    section_id: "10".to_string(),
                    title: "Music".to_string()
                },
                PlexLibrarySectionDto {
                    section_id: "13".to_string(),
                    title: "Classical".to_string()
                },
            ]
        );
    }

    #[test]
    fn config_never_persists_tokens_caches_single_bundle_and_clears() {
        let dir = std::env::temp_dir().join(format!("drums-plex-cfg-{}", next_temp_suffix()));
        fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("plex_config.json");
        let secrets = Arc::new(InMemorySecretStore::new());
        let mgr = PlexManager::with_dependencies(secrets.clone(), cfg_path.clone());

        mgr.update_secrets(|bundle| {
            bundle.auth_token = Some("super-secret-auth".to_string());
            bundle
                .server_tokens
                .insert("srv-1".to_string(), "super-secret-srv".to_string());
        })
        .unwrap();
        {
            let mut guard = mgr.state.lock().unwrap();
            guard.config.auth_mode = "pin".to_string();
            guard.config.selected_server_id = Some("srv-1".to_string());
            guard.active_base_url = Some("http://gen10:32400".to_string());
            guard.secrets_loaded = false;
            guard.secrets_cache = PlexSecretBundle::default();
            save_config(&mgr.config_file, &guard.config).unwrap();
        }
        let disk_text = fs::read_to_string(&cfg_path).unwrap();
        assert!(!disk_text.contains("super-secret"));
        assert!(!disk_text.to_lowercase().contains("token"));

        let calls_before_first_load = secrets.get_call_count();
        let (_, _, tok1, _) = mgr.current_pms_context().unwrap();
        assert_eq!(tok1, "super-secret-srv");
        let calls_after_first_load = secrets.get_call_count();
        assert!(calls_after_first_load > calls_before_first_load);
        // Subsequent context lookups must hit the in-memory cache (0 extra store reads).
        let (_, _, tok2, _) = mgr.current_pms_context().unwrap();
        assert_eq!(tok2, "super-secret-srv");
        assert_eq!(secrets.get_call_count(), calls_after_first_load);
        assert!(secrets.map.lock().unwrap().contains_key(SECRETS_BUNDLE_KEY));

        let orig_client_id = mgr.current_client_id();
        mgr.disconnect().unwrap();
        assert_eq!(mgr.current_client_id(), orig_client_id);
        assert!(secrets.map.lock().unwrap().is_empty());
        assert_eq!(mgr.snapshot_state().auth_status, "signed-out");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_secret_store_enforces_0600_persists_and_deletes_file_when_empty() {
        let dir = std::env::temp_dir().join(format!("drums-plex-secrets-{}", next_temp_suffix()));
        fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("plex_config.json");
        let secrets_file = dir.join(SECRETS_FILE_NAME);

        let store = Arc::new(FileSecretStore::new(secrets_file.clone()));
        let mgr = PlexManager::with_dependencies(store, cfg_path.clone());
        mgr.update_secrets(|bundle| {
            bundle.auth_token = Some("auth-tok-1".to_string());
            bundle
                .server_tokens
                .insert("srv-1".to_string(), "srv-tok-1".to_string());
        })
        .unwrap();
        {
            let mut guard = mgr.state.lock().unwrap();
            guard.config.auth_mode = "pin".to_string();
            guard.config.selected_server_id = Some("srv-1".to_string());
            save_config(&mgr.config_file, &guard.config).unwrap();
        }

        assert!(secrets_file.exists());
        #[cfg(unix)]
        {
            let mode = fs::metadata(&secrets_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Update again and verify atomic rewrite preserves 0600 permissions.
        mgr.update_secrets(|bundle| {
            bundle
                .server_tokens
                .insert("srv-1".to_string(), "srv-tok-2".to_string());
        })
        .unwrap();
        #[cfg(unix)]
        {
            let mode = fs::metadata(&secrets_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let cfg_text = fs::read_to_string(&cfg_path).unwrap();
        assert!(!cfg_text.contains("auth-tok-1"));
        assert!(!cfg_text.contains("srv-tok-2"));

        // Fresh manager instance simulating app restart loads persisted tokens cleanly.
        let reloaded_store = Arc::new(FileSecretStore::new(secrets_file.clone()));
        let reloaded = PlexManager::with_dependencies(reloaded_store, cfg_path.clone());
        {
            let mut guard = reloaded.state.lock().unwrap();
            guard.active_base_url = Some("http://gen10:32400".to_string());
        }
        let (_, _, tok, _) = reloaded.current_pms_context().unwrap();
        assert_eq!(tok, "srv-tok-2");

        // Disconnect removes the secrets file completely.
        reloaded.disconnect().unwrap();
        assert!(!secrets_file.exists());
        assert_eq!(reloaded.snapshot_state().auth_status, "signed-out");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_plex_web_details_url_supports_hosted_and_manual_servers() {
        assert_eq!(
            build_plex_web_details_url("srv/1", "12345", None).unwrap(),
            "https://app.plex.tv/desktop/#!/server/srv%2F1/details?key=%2Flibrary%2Fmetadata%2F12345"
        );
        assert_eq!(
            build_plex_web_details_url("srv-1", "99", Some("http://gen10:32400/")).unwrap(),
            "http://gen10:32400/web/index.html#!/server/srv-1/details?key=%2Flibrary%2Fmetadata%2F99"
        );
        assert!(build_plex_web_details_url("", "99", None).is_err());
        assert!(build_plex_web_details_url("srv-1", "   ", None).is_err());
    }

    #[test]
    fn backfill_manifest_parent_rating_key_preserves_fields_and_rejects_traversal() {
        let dir = std::env::temp_dir().join(format!("drums-plex-backfill-{}", next_temp_suffix()));
        let track_id = "trk-0123456789abcdef";
        let bundle = dir.join(track_id);
        fs::create_dir_all(&bundle).unwrap();
        let manifest_path = bundle.join("manifest.json");
        atomic_write_json(
            &manifest_path,
            &json!({
                "schemaVersion": 1,
                "trackId": track_id,
                "plexSource": {
                    "serverMachineId": "srv-1",
                    "ratingKey": "42",
                    "partId": "99",
                    "audioCodec": "flac",
                    "container": "flac",
                    "importedAt": "2027-01-02T00:00:00Z"
                }
            }),
        )
        .unwrap();

        backfill_manifest_parent_rating_key(&dir, track_id, "777").unwrap();
        let updated = read_json_file(&manifest_path).unwrap().unwrap();
        assert_eq!(updated["plexSource"]["parentRatingKey"], json!("777"));
        assert_eq!(updated["plexSource"]["ratingKey"], json!("42"));

        // Must not overwrite an already-populated parentRatingKey.
        backfill_manifest_parent_rating_key(&dir, track_id, "888").unwrap();
        let unchanged = read_json_file(&manifest_path).unwrap().unwrap();
        assert_eq!(unchanged["plexSource"]["parentRatingKey"], json!("777"));

        assert!(backfill_manifest_parent_rating_key(&dir, "../etc", "777").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}

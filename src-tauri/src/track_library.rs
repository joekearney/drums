//! Local Phase A track library storage and `drums-extract` subprocess runner.
//!
//! Layout matches `tools/drums-extract/src/drums_extract/bundle.py` and Phase B Gen10:
//!   `~/Library/Application Support/Drums/tracks/<trackId>/`
//!     - `manifest.json` (never contains local filesystem paths)
//!     - `source_ref.json` (local-only source provenance)
//!     - `peaks.bin` (Int8 min/max @ 100 Hz)
//!     - `beatmaps/rev-NNNN.<draft|approved>.v1.json` + `latest.json`
//!     - `logits/<sourceHash>/{beat_logits.f16,downbeat_logits.f16,logits_meta.json}`
//!     - `stems/<contentHash>/{no_drums.flac,drums.flac,bass.flac,peaks.bin}`
//!     - `exports/v51_sd/`

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

pub const EXTRACTION_JOB_EVENT: &str = "track-extraction-job";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);
static JOB_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSummaryDto {
    pub track_id: String,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration_sec: f64,
    pub active_beat_map_revision: u32,
    pub active_beat_map_status: String,
    pub median_bpm: Option<f64>,
    pub bpm_min: Option<f64>,
    pub bpm_max: Option<f64>,
    pub chosen_mode: Option<String>,
    pub flag_count: usize,
    pub has_no_drums_stem: bool,
    pub has_drums_stem: bool,
    pub has_source_audio: bool,
    pub local_source_path: Option<String>,
    pub source_managed_by_app: bool,
    pub plex_source: Option<Value>,
    pub stem_tier: Option<String>,
    pub stem_separator: Option<String>,
    pub active_content_hash: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStemPathsDto {
    pub source_path: Option<String>,
    pub no_drums_path: Option<String>,
    pub drums_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionJobEventDto {
    pub job_id: String,
    pub track_id: String,
    pub stage: String,
    pub status: String,
    pub progress01: f64,
    pub message: String,
    pub error: Option<String>,
}

pub(crate) fn next_job_id(track_id: &str, stage: &str) -> String {
    let seq = JOB_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{track_id}-{stage}-{seq}")
}

pub(crate) fn next_temp_suffix() -> String {
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{pid}-{seq}-{nanos}")
}

/// Convert Unix epoch seconds to UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub(crate) fn utc_now_iso() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let sod = total_secs.rem_euclid(86_400);
    let hour = sod / 3_600;
    let minute = (sod % 3_600) / 60;
    let second = sod % 60;

    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }

    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

// ---------------------------------------------------------------------------
// Minimal pure-Rust SHA-256 (FIPS 180-4) to match Python derive_track_id()
// ---------------------------------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub(crate) struct Sha256 {
    state: [u32; 8],
    bit_len: u64,
    buf: [u8; 64],
    buf_len: usize,
}

impl Sha256 {
    pub(crate) fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            bit_len: 0,
            buf: [0; 64],
            buf_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    pub(crate) fn update(&mut self, mut data: &[u8]) {
        self.bit_len = self.bit_len.wrapping_add((data.len() as u64) * 8);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            Self::compress(&mut self.state, &self.buf);
            self.buf_len = 0;
            data = &data[need..];
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().expect("slice len 64");
            Self::compress(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    pub(crate) fn finalize_hex(mut self) -> String {
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for byte in &mut self.buf[self.buf_len..64] {
                *byte = 0;
            }
            Self::compress(&mut self.state, &self.buf);
            self.buf_len = 0;
        }
        for byte in &mut self.buf[self.buf_len..56] {
            *byte = 0;
        }
        self.buf[56..64].copy_from_slice(&self.bit_len.to_be_bytes());
        Self::compress(&mut self.state, &self.buf);

        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write as _;
            let _ = write!(out, "{word:08x}");
        }
        out
    }
}

#[cfg(test)]
pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize_hex()
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

pub fn derive_track_id(source_hash: &str) -> String {
    let prefix: String = source_hash.chars().take(16).collect();
    format!("trk-{prefix}")
}

// ---------------------------------------------------------------------------
// Path resolution & validation
// ---------------------------------------------------------------------------

pub fn validate_track_id(track_id: &str) -> Result<(), String> {
    if track_id.is_empty() || track_id.len() > 128 {
        return Err(format!("Invalid track ID: {track_id:?}"));
    }
    if !track_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!(
            "Invalid track ID {track_id:?}: only ASCII letters, digits, '-' and '_' are allowed"
        ));
    }
    Ok(())
}

pub(crate) fn resolve_app_data_root() -> PathBuf {
    if let Ok(override_dir) = std::env::var("DRUMS_APP_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(tracks_override) = std::env::var("DRUMS_TRACKS_DIR") {
        let trimmed = tracks_override.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            return p.parent().map(Path::to_path_buf).unwrap_or(p);
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    #[cfg(target_os = "macos")]
    {
        home.join("Library")
            .join("Application Support")
            .join("Drums")
    }
    #[cfg(not(target_os = "macos"))]
    {
        home.join(".local").join("share").join("drums")
    }
}

pub fn resolve_tracks_root() -> PathBuf {
    if let Ok(override_dir) = std::env::var("DRUMS_TRACKS_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    #[cfg(target_os = "macos")]
    {
        home.join("Library")
            .join("Application Support")
            .join("Drums")
            .join("tracks")
    }
    #[cfg(not(target_os = "macos"))]
    {
        home.join(".local").join("share").join("drums").join("tracks")
    }
}

pub fn resolve_extract_binary() -> PathBuf {
    if let Ok(explicit) = std::env::var("DRUMS_EXTRACT_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let rel = PathBuf::from("tools")
        .join("drums-extract")
        .join(".venv")
        .join("bin")
        .join("drums-extract");

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            let candidate = ancestor.join(&rel);
            if candidate.exists() {
                return candidate;
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join(&rel);
            if candidate.exists() {
                return candidate;
            }
        }
    }

    let manifest_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(&rel);
    if manifest_candidate.exists() {
        return manifest_candidate;
    }

    PathBuf::from("drums-extract")
}

// ---------------------------------------------------------------------------
// Atomic file helpers
// ---------------------------------------------------------------------------

pub(crate) fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_path = path.with_file_name(format!(".{name}.{}.tmp", next_temp_suffix()));
    let write_res = (|| -> Result<(), String> {
        let mut file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp_path.display()))?;
        file.write_all(data)
            .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync temp file {}: {e}", tmp_path.display()))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Failed to rename {} to {}: {e}", tmp_path.display(), path.display())
    })
}

pub(crate) fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Failed to serialize JSON for {}: {e}", path.display()))?;
    text.push('\n');
    atomic_write_bytes(path, text.as_bytes())
}

pub(crate) fn read_json_file(path: &Path) -> Result<Option<Value>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let val = serde_json::from_str(&text)
        .map_err(|e| format!("Failed to parse JSON {}: {e}", path.display()))?;
    Ok(Some(val))
}

fn parse_revision_filename(name: &str) -> Option<u32> {
    let rest = name.strip_prefix("rev-")?;
    let digits_end = rest.find('.')?;
    let num_str = &rest[..digits_end];
    if num_str.is_empty() || !num_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let suffix = &rest[digits_end..];
    if suffix != ".draft.v1.json" && suffix != ".approved.v1.json" {
        return None;
    }
    num_str.parse::<u32>().ok()
}

fn max_beatmap_revision(bundle_dir: &Path) -> u32 {
    let bm_dir = bundle_dir.join("beatmaps");
    let Ok(entries) = fs::read_dir(&bm_dir) else {
        return 0;
    };
    let mut max_rev = 0u32;
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if let Some(rev) = parse_revision_filename(name) {
                max_rev = max_rev.max(rev);
            }
        }
    }
    max_rev
}

fn extract_bpm_range(beatmap: &Value) -> (Option<f64>, Option<f64>) {
    if let Some(arr) = beatmap
        .get("localBpmCurve1Hz")
        .and_then(|v| v.as_array())
    {
        let mut min_v = f64::INFINITY;
        let mut max_v = f64::NEG_INFINITY;
        for item in arr {
            if let Some(x) = item.as_f64() {
                if x.is_finite() && x > 0.0 {
                    min_v = min_v.min(x);
                    max_v = max_v.max(x);
                }
            }
        }
        if min_v.is_finite() && max_v.is_finite() {
            return (Some(min_v), Some(max_v));
        }
    }

    if let Some(beats) = beatmap.get("beats").and_then(|v| v.as_array()) {
        let mut min_v = f64::INFINITY;
        let mut max_v = f64::NEG_INFINITY;
        for win in beats.windows(2) {
            if let (Some(t0), Some(t1)) = (
                win[0].get("timeSec").and_then(|v| v.as_f64()),
                win[1].get("timeSec").and_then(|v| v.as_f64()),
            ) {
                let dt = t1 - t0;
                if dt > 0.05 && dt < 5.0 {
                    let bpm = 60.0 / dt;
                    min_v = min_v.min(bpm);
                    max_v = max_v.max(bpm);
                }
            }
        }
        if min_v.is_finite() && max_v.is_finite() {
            return (Some(min_v), Some(max_v));
        }
    }

    (None, None)
}

fn read_source_ref_info(bundle_dir: &Path) -> (Option<String>, bool) {
    let Ok(Some(source_ref)) = read_json_file(&bundle_dir.join("source_ref.json")) else {
        return (None, false);
    };
    let managed = source_ref
        .get("managedByApp")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let local_path = source_ref
        .get("localPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|raw| Path::new(raw).exists())
        .map(ToOwned::to_owned);
    let managed_existing = managed && local_path.is_some();
    (local_path, managed_existing)
}

fn read_source_ref_local_path(bundle_dir: &Path) -> Option<String> {
    read_source_ref_info(bundle_dir).0
}

fn resolve_stem_file(bundle_dir: &Path, manifest: &Value, key: &str) -> Option<String> {
    let rel = manifest
        .get("stems")
        .and_then(|s| s.get("files"))
        .and_then(|f| f.get(key))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    // Reject absolute paths or traversal segments inside manifest stem references.
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    let full = bundle_dir.join(rel_path);
    if full.exists() {
        Some(full.to_string_lossy().into_owned())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Testable filesystem operations (parameterized by `tracks_root`)
// ---------------------------------------------------------------------------

pub fn list_tracks_in_dir(tracks_root: &Path) -> Result<Vec<TrackSummaryDto>, String> {
    if !tracks_root.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(tracks_root)
        .map_err(|e| format!("Failed to read tracks dir {}: {e}", tracks_root.display()))?;

    let mut summaries = Vec::new();
    for entry in entries.flatten() {
        let bundle_dir = entry.path();
        if !bundle_dir.is_dir() {
            continue;
        }
        let manifest_path = bundle_dir.join("manifest.json");
        let Ok(Some(manifest)) = read_json_file(&manifest_path) else {
            continue;
        };

        let dir_name = entry.file_name().to_string_lossy().into_owned();
        let track_id = manifest
            .get("trackId")
            .and_then(|v| v.as_str())
            .unwrap_or(&dir_name)
            .to_string();
        let title = manifest
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(&track_id)
            .to_string();
        let artist = manifest
            .get("artist")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let album = manifest
            .get("album")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let duration_sec = manifest
            .get("durationSec")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let active_beat_map_revision = manifest
            .get("activeBeatMapRevision")
            .and_then(|v| v.as_u64())
            .unwrap_or(1) as u32;
        let active_beat_map_status = manifest
            .get("activeBeatMapStatus")
            .and_then(|v| v.as_str())
            .unwrap_or("draft")
            .to_string();
        let active_content_hash = manifest
            .get("activeContentHash")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let updated_at = manifest
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);

        let latest_bm = read_json_file(&bundle_dir.join("beatmaps").join("latest.json"))
            .ok()
            .flatten();
        let (median_bpm, bpm_min, bpm_max, chosen_mode, flag_count) =
            if let Some(bm) = latest_bm.as_ref() {
                let med = bm
                    .get("gridInfo")
                    .and_then(|g| g.get("medianBpm"))
                    .and_then(|v| v.as_f64());
                let (bmin, bmax) = extract_bpm_range(bm);
                let mode = bm
                    .get("gridInfo")
                    .and_then(|g| g.get("chosenMode"))
                    .and_then(|v| v.as_str())
                    .map(ToOwned::to_owned);
                let flags = bm
                    .get("flaggedRegions")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter(|f| {
                                f.get("reviewStatus")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("open")
                                    == "open"
                            })
                            .count()
                    })
                    .unwrap_or(0);
                (med, bmin.or(med), bmax.or(med), mode, flags)
            } else {
                (None, None, None, None, 0)
            };

        let has_no_drums_stem = resolve_stem_file(&bundle_dir, &manifest, "noDrums").is_some();
        let has_drums_stem = resolve_stem_file(&bundle_dir, &manifest, "drums").is_some();
        let (raw_local_source_path, source_managed_by_app) = read_source_ref_info(&bundle_dir);
        let has_source_audio = raw_local_source_path.is_some();
        let local_source_path = if source_managed_by_app {
            None
        } else {
            raw_local_source_path
        };
        let plex_source = manifest.get("plexSource").cloned();
        let stem_tier = manifest
            .get("stems")
            .and_then(|s| s.get("tier"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let stem_separator = manifest
            .get("stems")
            .and_then(|s| s.get("separator"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);

        summaries.push(TrackSummaryDto {
            track_id,
            title,
            artist,
            album,
            duration_sec,
            active_beat_map_revision,
            active_beat_map_status,
            median_bpm,
            bpm_min,
            bpm_max,
            chosen_mode,
            flag_count,
            has_no_drums_stem,
            has_drums_stem,
            has_source_audio,
            local_source_path,
            source_managed_by_app,
            plex_source,
            stem_tier,
            stem_separator,
            active_content_hash,
            updated_at,
        });
    }

    summaries.sort_by(|a, b| {
        b.updated_at
            .as_deref()
            .unwrap_or("")
            .cmp(a.updated_at.as_deref().unwrap_or(""))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    Ok(summaries)
}

pub fn get_track_in_dir(tracks_root: &Path, track_id: &str) -> Result<Option<Value>, String> {
    validate_track_id(track_id)?;
    read_json_file(&tracks_root.join(track_id).join("manifest.json"))
}

pub fn get_beatmap_in_dir(
    tracks_root: &Path,
    track_id: &str,
    rev: Option<u32>,
) -> Result<Option<Value>, String> {
    validate_track_id(track_id)?;
    let bm_dir = tracks_root.join(track_id).join("beatmaps");
    match rev {
        None => read_json_file(&bm_dir.join("latest.json")),
        Some(r) => {
            let approved = bm_dir.join(format!("rev-{r:04}.approved.v1.json"));
            if approved.exists() {
                return read_json_file(&approved);
            }
            let draft = bm_dir.join(format!("rev-{r:04}.draft.v1.json"));
            if draft.exists() {
                return read_json_file(&draft);
            }
            Ok(None)
        }
    }
}

pub fn save_beatmap_in_dir(tracks_root: &Path, mut beat_map: Value) -> Result<Value, String> {
    let track_id = beat_map
        .get("trackId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "BeatMap missing string trackId".to_string())?
        .to_string();
    validate_track_id(&track_id)?;

    let status = beat_map
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("draft");
    let status = if status == "approved" {
        "approved"
    } else {
        "draft"
    };

    let bundle_dir = tracks_root.join(&track_id);
    if !bundle_dir.join("manifest.json").exists() {
        return Err(format!("Track bundle not found for {track_id}"));
    }

    let prev_rev = max_beatmap_revision(&bundle_dir);
    let next_rev = prev_rev + 1;
    let obj = beat_map
        .as_object_mut()
        .ok_or_else(|| "BeatMap must be a JSON object".to_string())?;
    obj.insert("revision".to_string(), json!(next_rev));
    obj.insert("status".to_string(), json!(status));
    if prev_rev > 0 && !obj.contains_key("baseRevision") {
        obj.insert("baseRevision".to_string(), json!(prev_rev));
    }

    let bm_dir = bundle_dir.join("beatmaps");
    let rev_path = bm_dir.join(format!("rev-{next_rev:04}.{status}.v1.json"));
    if rev_path.exists() {
        return Err(format!(
            "Immutable beatmap revision already exists: {}",
            rev_path.display()
        ));
    }
    atomic_write_json(&rev_path, &beat_map)?;
    atomic_write_json(&bm_dir.join("latest.json"), &beat_map)?;

    let manifest_path = bundle_dir.join("manifest.json");
    if let Some(mut manifest) = read_json_file(&manifest_path)? {
        if let Some(m_obj) = manifest.as_object_mut() {
            m_obj.insert("activeBeatMapRevision".to_string(), json!(next_rev));
            m_obj.insert("activeBeatMapStatus".to_string(), json!(status));
            m_obj.insert("updatedAt".to_string(), json!(utc_now_iso()));
        }
        atomic_write_json(&manifest_path, &manifest)?;
    }

    Ok(beat_map)
}

pub fn get_local_stem_paths_in_dir(
    tracks_root: &Path,
    track_id: &str,
) -> Result<LocalStemPathsDto, String> {
    validate_track_id(track_id)?;
    let bundle_dir = tracks_root.join(track_id);
    let source_path = read_source_ref_local_path(&bundle_dir);
    let manifest = read_json_file(&bundle_dir.join("manifest.json"))?;
    let (no_drums_path, drums_path) = if let Some(m) = manifest.as_ref() {
        (
            resolve_stem_file(&bundle_dir, m, "noDrums"),
            resolve_stem_file(&bundle_dir, m, "drums"),
        )
    } else {
        (None, None)
    };
    Ok(LocalStemPathsDto {
        source_path,
        no_drums_path,
        drums_path,
    })
}

pub fn read_peaks_in_dir(tracks_root: &Path, track_id: &str) -> Result<Option<Vec<u8>>, String> {
    validate_track_id(track_id)?;
    let bundle_dir = tracks_root.join(track_id);
    let direct = bundle_dir.join("peaks.bin");
    if direct.exists() {
        let bytes = fs::read(&direct)
            .map_err(|e| format!("Failed to read peaks {}: {e}", direct.display()))?;
        return Ok(Some(bytes));
    }
    if let Some(manifest) = read_json_file(&bundle_dir.join("manifest.json"))? {
        if let Some(stem_peaks) = resolve_stem_file(&bundle_dir, &manifest, "peaks") {
            let p = Path::new(&stem_peaks);
            let bytes = fs::read(p)
                .map_err(|e| format!("Failed to read stem peaks {}: {e}", p.display()))?;
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Native file picker & subprocess runner
// ---------------------------------------------------------------------------

pub fn pick_local_audio_file() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"POSIX path of (choose file with prompt "Select an audio file to import" of type {"public.audio"})"#;
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("Failed to launch Finder file picker: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("-128") || stderr.to_lowercase().contains("user canceled") {
                return Ok(None);
            }
            return Err(format!("File picker failed: {}", stderr.trim()));
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Native file picker is only supported on macOS".to_string())
    }
}

pub(crate) fn emit_job(app: Option<&AppHandle>, event: &ExtractionJobEventDto) {
    if let Some(handle) = app {
        let _ = handle.emit(EXTRACTION_JOB_EVENT, event);
    }
}

fn run_extract_command_streaming(
    app: Option<&AppHandle>,
    job_id: &str,
    track_id: &str,
    stage: &str,
    args: &[String],
) -> Result<Value, String> {
    let bin = resolve_extract_binary();
    let mut child = Command::new(&bin)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn {} ({args:?}): {e}", bin.display()))?;

    let stderr_handle = child.stderr.take().map(|err_pipe| {
        thread::spawn(move || {
            let mut text = String::new();
            let mut reader = BufReader::new(err_pipe);
            let _ = reader.read_to_string(&mut text);
            text
        })
    });

    let mut complete_payload: Option<Value> = None;
    let mut error_message: Option<String> = None;

    if let Some(stdout) = child.stdout.take() {
        let reader = BufReader::new(stdout);
        for line_res in reader.lines() {
            let Ok(line) = line_res else {
                continue;
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let ev_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match ev_type {
                "progress" => {
                    let progress01 = parsed
                        .get("progress01")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0);
                    let message = parsed
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Working…")
                        .to_string();
                    emit_job(
                        app,
                        &ExtractionJobEventDto {
                            job_id: job_id.to_string(),
                            track_id: track_id.to_string(),
                            stage: stage.to_string(),
                            status: "running".to_string(),
                            progress01,
                            message,
                            error: None,
                        },
                    );
                }
                "complete" => {
                    complete_payload = Some(parsed);
                    emit_job(
                        app,
                        &ExtractionJobEventDto {
                            job_id: job_id.to_string(),
                            track_id: track_id.to_string(),
                            stage: stage.to_string(),
                            status: "complete".to_string(),
                            progress01: 1.0,
                            message: "Complete".to_string(),
                            error: None,
                        },
                    );
                }
                "error" => {
                    let msg = parsed
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Extraction error")
                        .to_string();
                    error_message = Some(msg);
                }
                _ => {}
            }
        }
    }

    let status = child
        .wait()
        .map_err(|e| format!("Failed waiting for {}: {e}", bin.display()))?;
    let stderr_text = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if let Some(msg) = error_message {
        emit_job(
            app,
            &ExtractionJobEventDto {
                job_id: job_id.to_string(),
                track_id: track_id.to_string(),
                stage: stage.to_string(),
                status: "error".to_string(),
                progress01: 0.0,
                message: "Failed".to_string(),
                error: Some(msg.clone()),
            },
        );
        return Err(msg);
    }

    if !status.success() {
        let tail: String = stderr_text
            .lines()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        let msg = if tail.is_empty() {
            format!("drums-extract {stage} exited with status {status}")
        } else {
            format!("drums-extract {stage} exited with status {status}: {tail}")
        };
        emit_job(
            app,
            &ExtractionJobEventDto {
                job_id: job_id.to_string(),
                track_id: track_id.to_string(),
                stage: stage.to_string(),
                status: "error".to_string(),
                progress01: 0.0,
                message: "Failed".to_string(),
                error: Some(msg.clone()),
            },
        );
        return Err(msg);
    }

    complete_payload.ok_or_else(|| {
        format!("drums-extract {stage} exited cleanly without emitting a complete event")
    })
}

fn spawn_background_separation(
    app: AppHandle,
    track_id: String,
    source_path: String,
    bundle_dir: PathBuf,
    tier: String,
) -> String {
    let job_id = next_job_id(&track_id, "separate-stems");
    let job_id_bg = job_id.clone();
    emit_job(
        Some(&app),
        &ExtractionJobEventDto {
            job_id: job_id.clone(),
            track_id: track_id.clone(),
            stage: "separate-stems".to_string(),
            status: "running".to_string(),
            progress01: 0.02,
            message: if tier == "preview" {
                "Queued Demucs MLX stem separation…".to_string()
            } else {
                "Queued BS-Roformer-SW (High Quality) stem separation…".to_string()
            },
            error: None,
        },
    );

    thread::spawn(move || {
        let args = vec![
            "separate-stems".to_string(),
            source_path,
            "--out-dir".to_string(),
            bundle_dir.to_string_lossy().into_owned(),
            "--tier".to_string(),
            tier,
        ];
        let _ = run_extract_command_streaming(
            Some(&app),
            &job_id_bg,
            &track_id,
            "separate-stems",
            &args,
        );
    });

    job_id
}

pub fn import_local_file(app: &AppHandle, source_path: &str) -> Result<Value, String> {
    let source = Path::new(source_path);
    if !source.exists() || !source.is_file() {
        return Err(format!("Source audio file not found: {source_path}"));
    }
    let source_hash = sha256_file(source)?;
    let track_id = derive_track_id(&source_hash);
    let tracks_root = resolve_tracks_root();
    let bundle_dir = tracks_root.join(&track_id);
    fs::create_dir_all(&bundle_dir)
        .map_err(|e| format!("Failed to create bundle dir {}: {e}", bundle_dir.display()))?;

    let job_id = next_job_id(&track_id, "extract-beatmap");
    emit_job(
        Some(app),
        &ExtractionJobEventDto {
            job_id: job_id.clone(),
            track_id: track_id.clone(),
            stage: "extract-beatmap".to_string(),
            status: "running".to_string(),
            progress01: 0.02,
            message: "Extracting BeatMap…".to_string(),
            error: None,
        },
    );

    let args = vec![
        "extract-beatmap".to_string(),
        source_path.to_string(),
        "--out-dir".to_string(),
        bundle_dir.to_string_lossy().into_owned(),
        "--track-id".to_string(),
        track_id.clone(),
    ];
    let _ = run_extract_command_streaming(Some(app), &job_id, &track_id, "extract-beatmap", &args)?;

    let manifest = get_track_in_dir(&tracks_root, &track_id)?
        .ok_or_else(|| format!("extract-beatmap completed without writing manifest.json for {track_id}"))?;

    // Kick off Stage 1 default fast separation (demucs-mlx on Apple Silicon; PyTorch htdemucs fallback).
    let has_no_drums = resolve_stem_file(&bundle_dir, &manifest, "noDrums").is_some();
    if !has_no_drums {
        let _ = spawn_background_separation(
            app.clone(),
            track_id,
            source_path.to_string(),
            bundle_dir,
            "preview".to_string(),
        );
    }

    Ok(manifest)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn import_plex_downloaded_file(
    app: &AppHandle,
    track_id: &str,
    cached_source_path: &Path,
    source_hash: &str,
    plex_title: &str,
    plex_artist: &str,
    plex_album: &str,
    plex_source_meta: Value,
) -> Result<Value, String> {
    validate_track_id(track_id)?;
    if !cached_source_path.exists() || !cached_source_path.is_file() {
        return Err(format!(
            "Cached Plex source audio not found: {}",
            cached_source_path.display()
        ));
    }
    let tracks_root = resolve_tracks_root();
    let bundle_dir = tracks_root.join(track_id);
    fs::create_dir_all(&bundle_dir)
        .map_err(|e| format!("Failed to create bundle dir {}: {e}", bundle_dir.display()))?;

    let needs_extract = !bundle_dir.join("beatmaps").join("latest.json").exists()
        || !bundle_dir.join("manifest.json").exists();
    if needs_extract {
        let job_id = next_job_id(track_id, "extract-beatmap");
        emit_job(
            Some(app),
            &ExtractionJobEventDto {
                job_id: job_id.clone(),
                track_id: track_id.to_string(),
                stage: "extract-beatmap".to_string(),
                status: "running".to_string(),
                progress01: 0.02,
                message: "Extracting BeatMap…".to_string(),
                error: None,
            },
        );
        let args = vec![
            "extract-beatmap".to_string(),
            cached_source_path.to_string_lossy().into_owned(),
            "--out-dir".to_string(),
            bundle_dir.to_string_lossy().into_owned(),
            "--track-id".to_string(),
            track_id.to_string(),
        ];
        let _ = run_extract_command_streaming(
            Some(app),
            &job_id,
            track_id,
            "extract-beatmap",
            &args,
        )?;
    }

    let manifest_path = bundle_dir.join("manifest.json");
    let mut manifest = get_track_in_dir(&tracks_root, track_id)?.ok_or_else(|| {
        format!("extract-beatmap completed without writing manifest.json for {track_id}")
    })?;
    if let Some(m_obj) = manifest.as_object_mut() {
        if !plex_title.trim().is_empty() {
            m_obj.insert("title".to_string(), json!(plex_title.trim()));
        }
        if !plex_artist.trim().is_empty() {
            m_obj.insert("artist".to_string(), json!(plex_artist.trim()));
        }
        if !plex_album.trim().is_empty() {
            m_obj.insert("album".to_string(), json!(plex_album.trim()));
        }
        m_obj.insert("plexSource".to_string(), plex_source_meta);
        m_obj.insert("updatedAt".to_string(), json!(utc_now_iso()));
    }
    atomic_write_json(&manifest_path, &manifest)?;

    let size_bytes = fs::metadata(cached_source_path)
        .map(|m| m.len())
        .unwrap_or(0);
    let file_name = cached_source_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("source")
        .to_string();
    let source_ref = json!({
        "schemaVersion": 1,
        "origin": "plex",
        "managedByApp": true,
        "localPath": cached_source_path.to_string_lossy(),
        "fileName": file_name,
        "sha256": source_hash,
        "sizeBytes": size_bytes,
        "updatedAt": utc_now_iso(),
    });
    atomic_write_json(&bundle_dir.join("source_ref.json"), &source_ref)?;

    let has_no_drums = resolve_stem_file(&bundle_dir, &manifest, "noDrums").is_some();
    if !has_no_drums {
        let _ = spawn_background_separation(
            app.clone(),
            track_id.to_string(),
            cached_source_path.to_string_lossy().into_owned(),
            bundle_dir,
            "preview".to_string(),
        );
    }

    Ok(manifest)
}

pub fn clear_cached_source_in_dir(tracks_root: &Path, track_id: &str) -> Result<(), String> {
    validate_track_id(track_id)?;
    let bundle_dir = tracks_root.join(track_id);
    let source_ref_path = bundle_dir.join("source_ref.json");
    let Some(mut source_ref) = read_json_file(&source_ref_path)? else {
        return Ok(());
    };
    let managed = source_ref
        .get("managedByApp")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !managed {
        return Err("Cannot clear source audio that is not managed by Drums".to_string());
    }

    if let Some(raw_path) = source_ref
        .get("localPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let target = PathBuf::from(raw_path);
        if target.exists() {
            let canon_bundle = fs::canonicalize(&bundle_dir).map_err(|e| {
                format!(
                    "Failed to canonicalize bundle dir {}: {e}",
                    bundle_dir.display()
                )
            })?;
            let canon_target = fs::canonicalize(&target).map_err(|e| {
                format!(
                    "Failed to canonicalize source file {}: {e}",
                    target.display()
                )
            })?;
            if !canon_target.starts_with(&canon_bundle) {
                return Err(format!(
                    "Refusing to delete source audio outside bundle directory: {}",
                    target.display()
                ));
            }
            fs::remove_file(&canon_target).map_err(|e| {
                format!(
                    "Failed to delete cached source {}: {e}",
                    canon_target.display()
                )
            })?;
        }
    }

    if let Some(obj) = source_ref.as_object_mut() {
        obj.insert("localPath".to_string(), Value::Null);
        obj.insert("clearedAt".to_string(), json!(utc_now_iso()));
    }
    atomic_write_json(&source_ref_path, &source_ref)?;
    Ok(())
}

pub fn clear_cached_source(track_id: &str) -> Result<(), String> {
    clear_cached_source_in_dir(&resolve_tracks_root(), track_id)
}

pub fn start_stem_separation(app: &AppHandle, track_id: &str, tier: &str) -> Result<String, String> {
    validate_track_id(track_id)?;
    let normalized_tier = if tier == "preview" {
        "preview"
    } else if tier == "quality" {
        "quality"
    } else {
        return Err(format!("Unsupported separation tier: {tier}"));
    };
    let tracks_root = resolve_tracks_root();
    let bundle_dir = tracks_root.join(track_id);
    if !bundle_dir.exists() {
        return Err(format!("Track bundle not found: {track_id}"));
    }
    let source_path = read_source_ref_local_path(&bundle_dir)
        .ok_or_else(|| format!("Original source audio is unavailable for {track_id}"))?;
    Ok(spawn_background_separation(
        app.clone(),
        track_id.to_string(),
        source_path,
        bundle_dir,
        normalized_tier.to_string(),
    ))
}

pub fn resolve_beatmap(track_id: &str, request: &Value) -> Result<Value, String> {
    validate_track_id(track_id)?;
    let tracks_root = resolve_tracks_root();
    let bundle_dir = tracks_root.join(track_id);
    if !bundle_dir.join("beatmaps").join("latest.json").exists() {
        return Err(format!("No BeatMap found for {track_id}"));
    }

    let suffix = next_temp_suffix();
    let req_path = std::env::temp_dir().join(format!("drums-resolve-req-{suffix}.json"));
    let out_path = std::env::temp_dir().join(format!("drums-resolve-out-{suffix}.json"));

    atomic_write_json(&req_path, request)?;
    let args = vec![
        "resolve".to_string(),
        "--bundle".to_string(),
        bundle_dir.to_string_lossy().into_owned(),
        "--request".to_string(),
        req_path.to_string_lossy().into_owned(),
        "--out".to_string(),
        out_path.to_string_lossy().into_owned(),
    ];

    let job_id = next_job_id(track_id, "resolve");
    let run_res = run_extract_command_streaming(None, &job_id, track_id, "resolve", &args);
    let _ = fs::remove_file(&req_path);
    if let Err(err) = run_res {
        let _ = fs::remove_file(&out_path);
        return Err(err);
    }

    let resolved = read_json_file(&out_path)?;
    let _ = fs::remove_file(&out_path);
    resolved.ok_or_else(|| "resolve completed without producing output JSON".to_string())
}

pub fn export_v51_wav(
    app: &AppHandle,
    track_id: &str,
    accent_downbeat: bool,
    out_dir: Option<&str>,
) -> Result<Vec<String>, String> {
    validate_track_id(track_id)?;
    let tracks_root = resolve_tracks_root();
    let bundle_dir = tracks_root.join(track_id);
    if !bundle_dir.join("manifest.json").exists() {
        return Err(format!("Track bundle not found: {track_id}"));
    }

    let target_dir = match out_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => bundle_dir.join("exports").join("v51_sd"),
    };
    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create export dir {}: {e}", target_dir.display()))?;

    let mut args = vec![
        "export-v51-wav".to_string(),
        "--bundle".to_string(),
        bundle_dir.to_string_lossy().into_owned(),
        "--out-dir".to_string(),
        target_dir.to_string_lossy().into_owned(),
    ];
    if accent_downbeat {
        args.push("--accent-downbeat".to_string());
    }

    let job_id = next_job_id(track_id, "export-v51-wav");
    emit_job(
        Some(app),
        &ExtractionJobEventDto {
            job_id: job_id.clone(),
            track_id: track_id.to_string(),
            stage: "export-v51-wav".to_string(),
            status: "running".to_string(),
            progress01: 0.1,
            message: "Rendering Roland V51 WAV pair…".to_string(),
            error: None,
        },
    );

    let payload =
        run_extract_command_streaming(Some(app), &job_id, track_id, "export-v51-wav", &args)?;
    let files = payload
        .get("files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(files)
}

fn resolve_reveal_target_in_dir(tracks_root: &Path, track_id: &str) -> Result<(PathBuf, bool), String> {
    validate_track_id(track_id)?;
    let bundle_dir = tracks_root.join(track_id);
    let source_ref = read_json_file(&bundle_dir.join("source_ref.json"))?
        .ok_or_else(|| "No local source reference found for this track.".to_string())?;
    if source_ref
        .get("managedByApp")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return Err("App-managed cached downloads cannot be revealed as local files.".to_string());
    }
    let raw_path = source_ref
        .get("localPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "No local file path recorded for this track.".to_string())?;
    let path = PathBuf::from(raw_path);
    if path.exists() {
        return Ok((path, true));
    }
    if let Some(parent) = path.parent().filter(|p| p.exists()) {
        return Ok((parent.to_path_buf(), false));
    }
    Err("Local source file or folder no longer exists on disk.".to_string())
}

pub fn reveal_source_in_finder(track_id: &str) -> Result<(), String> {
    let (target, is_file) = resolve_reveal_target_in_dir(&resolve_tracks_root(), track_id)?;
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/open");
        if is_file {
            cmd.arg("-R");
        }
        cmd.arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {e}"))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (target, is_file);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("drums-lib-test-{label}-{}", next_temp_suffix()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn sha256_matches_standard_vectors_and_derives_track_id() {
        assert_eq!(
            sha256_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_bytes(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            derive_track_id("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            "trk-ba7816bf8f01cfea"
        );
    }

    #[test]
    fn validate_track_id_rejects_traversal_and_special_chars() {
        assert!(validate_track_id("trk-0123456789abcdef").is_ok());
        assert!(validate_track_id("track_1-A").is_ok());
        assert!(validate_track_id("").is_err());
        assert!(validate_track_id("../etc").is_err());
        assert!(validate_track_id("a/b").is_err());
        assert!(validate_track_id("a\\b").is_err());
        assert!(validate_track_id("foo bar").is_err());
    }

    #[test]
    fn scans_reads_saves_immutable_revisions_and_keeps_source_ref_separate() {
        let root = make_temp_dir("crud");
        let track_id = "trk-0123456789abcdef";
        let bundle = root.join(track_id);
        let stem_dir = bundle.join("stems").join("abcd1234");
        fs::create_dir_all(&stem_dir).expect("stem dir");
        fs::create_dir_all(bundle.join("beatmaps")).expect("beatmaps dir");

        let dummy_source = root.join("song.flac");
        fs::write(&dummy_source, b"audio-bytes").expect("dummy source");
        fs::write(stem_dir.join("no_drums.flac"), b"flac-bytes").expect("dummy stem");
        fs::write(bundle.join("peaks.bin"), vec![10u8, 246u8, 20u8, 236u8]).expect("peaks");

        let manifest = json!({
            "schemaVersion": 1,
            "trackId": track_id,
            "title": "Queen Bee",
            "artist": "Joshua Milo",
            "durationSec": 631.0,
            "sourceHash": "0123456789abcdef0123456789abcdef",
            "activeBeatMapRevision": 1,
            "activeBeatMapStatus": "draft",
            "activeContentHash": "abcd1234",
            "stems": {
                "contentHash": "abcd1234",
                "separator": "bs-roformer-sw",
                "tier": "quality",
                "method": "direct_sum",
                "resampler": "soxr_hq",
                "sampleRate": 44100,
                "format": "flac-24-l8",
                "uniformGainScale": 1.0,
                "files": {
                    "noDrums": "stems/abcd1234/no_drums.flac"
                }
            },
            "updatedAt": "2027-01-01T00:00:00Z"
        });
        atomic_write_json(&bundle.join("manifest.json"), &manifest).expect("manifest");

        let source_ref = json!({
            "schemaVersion": 1,
            "localPath": dummy_source.to_string_lossy(),
            "fileName": "song.flac"
        });
        let source_ref_path = bundle.join("source_ref.json");
        atomic_write_json(&source_ref_path, &source_ref).expect("source_ref");
        let orig_source_ref = fs::read_to_string(&source_ref_path).expect("read source_ref");

        let rev1 = json!({
            "schemaVersion": 1,
            "id": "bm-qb-1",
            "trackId": track_id,
            "revision": 1,
            "status": "draft",
            "durationSec": 631.0,
            "globalOffsetMs": 0.0,
            "gridInfo": { "medianBpm": 115.96, "chosenMode": "adaptive-tempo" },
            "flaggedRegions": [
                { "id": "f1" },
                { "id": "f2", "reviewStatus": "open" },
                { "id": "f3", "reviewStatus": "approved" },
                { "id": "f4", "reviewStatus": "dismissed" }
            ],
            "localBpmCurve1Hz": [112.4, 116.0, 120.2]
        });
        atomic_write_json(&bundle.join("beatmaps").join("rev-0001.draft.v1.json"), &rev1)
            .expect("rev1");
        atomic_write_json(&bundle.join("beatmaps").join("latest.json"), &rev1).expect("latest");

        // List tracks
        let list = list_tracks_in_dir(&root).expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].track_id, track_id);
        assert_eq!(list[0].flag_count, 2);
        assert!(list[0].has_no_drums_stem);
        assert!(!list[0].has_drums_stem);
        assert!(list[0].has_source_audio);
        assert_eq!(list[0].stem_tier.as_deref(), Some("quality"));
        assert_eq!(list[0].stem_separator.as_deref(), Some("bs-roformer-sw"));
        assert_eq!(list[0].bpm_min, Some(112.4));
        assert_eq!(list[0].bpm_max, Some(120.2));

        // Save approved rev2 without overwriting rev1 or leaking localPath into manifest.json
        let mut rev2_in = rev1.clone();
        rev2_in["status"] = json!("approved");
        let saved = save_beatmap_in_dir(&root, rev2_in).expect("save rev2");
        assert_eq!(saved["revision"], json!(2));
        assert_eq!(saved["baseRevision"], json!(1));
        assert_eq!(saved["status"], json!("approved"));
        assert!(bundle.join("beatmaps").join("rev-0001.draft.v1.json").exists());
        assert!(bundle.join("beatmaps").join("rev-0002.approved.v1.json").exists());

        let loaded_rev1 = get_beatmap_in_dir(&root, track_id, Some(1))
            .expect("rev1")
            .expect("some");
        assert_eq!(loaded_rev1["status"], json!("draft"));
        let loaded_latest = get_beatmap_in_dir(&root, track_id, None)
            .expect("latest")
            .expect("some");
        assert_eq!(loaded_latest["revision"], json!(2));

        let manifest_text = fs::read_to_string(bundle.join("manifest.json")).expect("manifest text");
        assert!(!manifest_text.contains("localPath"));
        assert!(!manifest_text.contains("song.flac"));
        assert_eq!(
            fs::read_to_string(&source_ref_path).expect("source_ref after"),
            orig_source_ref
        );

        let updated_manifest = get_track_in_dir(&root, track_id)
            .expect("get_track")
            .expect("some");
        assert_eq!(updated_manifest["activeBeatMapRevision"], json!(2));
        assert_eq!(updated_manifest["activeBeatMapStatus"], json!("approved"));

        let paths = get_local_stem_paths_in_dir(&root, track_id).expect("stem paths");
        assert!(paths.source_path.is_some());
        assert!(paths.no_drums_path.is_some());
        assert!(paths.drums_path.is_none());

        let peaks = read_peaks_in_dir(&root, track_id)
            .expect("peaks")
            .expect("some peaks");
        assert_eq!(peaks, vec![10u8, 246u8, 20u8, 236u8]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_cached_source_deletes_only_managed_in_bundle_file() {
        let root = make_temp_dir("clear-source");
        let track_id = "trk-aaaaaaaaaaaaaaaa";
        let bundle = root.join(track_id);
        let stem_dir = bundle.join("stems").join("abcd1234");
        fs::create_dir_all(&stem_dir).expect("stem dir");
        fs::create_dir_all(bundle.join("beatmaps")).expect("beatmaps dir");

        let cached_source = bundle.join("source.flac");
        fs::write(&cached_source, b"cached-plex-flac").expect("write cached source");
        fs::write(stem_dir.join("no_drums.flac"), b"stem-bytes").expect("write stem");

        let manifest = json!({
            "schemaVersion": 1,
            "trackId": track_id,
            "title": "Plex Song",
            "artist": "Plex Artist",
            "durationSec": 200.0,
            "sourceHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "activeBeatMapRevision": 1,
            "activeBeatMapStatus": "approved",
            "plexSource": {
                "serverMachineId": "srv-1",
                "ratingKey": "42",
                "partId": "99",
                "audioCodec": "flac",
                "container": "flac",
                "importedAt": "2027-01-02T00:00:00Z"
            },
            "stems": {
                "contentHash": "abcd1234",
                "separator": "demucs-mlx-htdemucs",
                "tier": "preview",
                "method": "direct_sum",
                "resampler": "soxr_hq",
                "sampleRate": 44100,
                "format": "flac-24-l8",
                "uniformGainScale": 1.0,
                "files": { "noDrums": "stems/abcd1234/no_drums.flac" }
            }
        });
        atomic_write_json(&bundle.join("manifest.json"), &manifest).expect("manifest");
        atomic_write_json(
            &bundle.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "plex",
                "managedByApp": true,
                "localPath": cached_source.to_string_lossy(),
                "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            }),
        )
        .expect("source_ref");

        let before = list_tracks_in_dir(&root).expect("list before");
        assert!(before[0].has_source_audio);
        assert!(before[0].source_managed_by_app);
        assert_eq!(
            before[0]
                .plex_source
                .as_ref()
                .and_then(|v| v.get("ratingKey"))
                .and_then(|v| v.as_str()),
            Some("42")
        );

        clear_cached_source_in_dir(&root, track_id).expect("clear managed source");
        assert!(!cached_source.exists());
        assert!(stem_dir.join("no_drums.flac").exists());
        assert!(bundle.join("manifest.json").exists());

        let after = list_tracks_in_dir(&root).expect("list after");
        assert!(!after[0].has_source_audio);
        assert!(!after[0].source_managed_by_app);
        assert!(after[0].has_no_drums_stem);
        assert!(after[0].plex_source.is_some());

        let sr = read_json_file(&bundle.join("source_ref.json"))
            .expect("read sr")
            .expect("some sr");
        assert!(sr.get("localPath").expect("localPath key").is_null());
        assert!(sr.get("clearedAt").is_some());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_cached_source_refuses_unmanaged_and_external_paths() {
        let root = make_temp_dir("clear-guards");
        let external_file = root.join("external.flac");
        fs::write(&external_file, b"user-original-file").expect("external");

        // Case 1: Finder import (managedByApp missing / false)
        let t1 = "trk-1111111111111111";
        let b1 = root.join(t1);
        fs::create_dir_all(&b1).expect("b1");
        atomic_write_json(
            &b1.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "local",
                "managedByApp": false,
                "localPath": external_file.to_string_lossy()
            }),
        )
        .expect("sr1");
        assert!(clear_cached_source_in_dir(&root, t1).is_err());
        assert!(external_file.exists());

        // Case 2: managedByApp true, but localPath points outside bundle_dir
        let t2 = "trk-2222222222222222";
        let b2 = root.join(t2);
        fs::create_dir_all(&b2).expect("b2");
        atomic_write_json(
            &b2.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "plex",
                "managedByApp": true,
                "localPath": external_file.to_string_lossy()
            }),
        )
        .expect("sr2");
        assert!(clear_cached_source_in_dir(&root, t2).is_err());
        assert!(external_file.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reveal_target_resolves_local_file_or_parent_and_rejects_managed() {
        let root = make_temp_dir("reveal-source");
        let music_dir = root.join("music");
        fs::create_dir_all(&music_dir).expect("music dir");
        let local_file = music_dir.join("song.flac");
        fs::write(&local_file, b"audio").expect("local file");
        let missing_file = music_dir.join("moved.flac");

        // 1. Existing local file -> reveals file (`is_file == true`) and appears in list_tracks_in_dir
        let t_local = "trk-3333333333333333";
        let b_local = root.join(t_local);
        fs::create_dir_all(&b_local).expect("b_local");
        atomic_write_json(
            &b_local.join("manifest.json"),
            &json!({
                "schemaVersion": 1,
                "trackId": t_local,
                "title": "Local Track",
                "durationSec": 120.0,
                "sourceHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "activeBeatMapRevision": 1,
                "activeBeatMapStatus": "approved"
            }),
        )
        .expect("manifest local");
        atomic_write_json(
            &b_local.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "local",
                "managedByApp": false,
                "localPath": local_file.to_string_lossy()
            }),
        )
        .expect("sr local");

        let (target, is_file) = resolve_reveal_target_in_dir(&root, t_local).expect("reveal file");
        assert_eq!(target, local_file);
        assert!(is_file);

        // 2. Missing file with existing parent dir -> opens parent folder (`is_file == false`)
        let t_missing = "trk-4444444444444444";
        let b_missing = root.join(t_missing);
        fs::create_dir_all(&b_missing).expect("b_missing");
        atomic_write_json(
            &b_missing.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "local",
                "managedByApp": false,
                "localPath": missing_file.to_string_lossy()
            }),
        )
        .expect("sr missing");

        let (parent_target, is_parent_file) =
            resolve_reveal_target_in_dir(&root, t_missing).expect("reveal parent");
        assert_eq!(parent_target, music_dir);
        assert!(!is_parent_file);

        // 3. App-managed Plex cached source -> rejected & hidden from list_tracks_in_dir
        let t_managed = "trk-5555555555555555";
        let b_managed = root.join(t_managed);
        fs::create_dir_all(&b_managed).expect("b_managed");
        let cached_file = b_managed.join("source.flac");
        fs::write(&cached_file, b"plex").expect("cached");
        atomic_write_json(
            &b_managed.join("manifest.json"),
            &json!({
                "schemaVersion": 1,
                "trackId": t_managed,
                "title": "Plex Track",
                "durationSec": 180.0,
                "sourceHash": "cccccccccccccccccccccccccccccccc",
                "activeBeatMapRevision": 1,
                "activeBeatMapStatus": "draft"
            }),
        )
        .expect("manifest managed");
        atomic_write_json(
            &b_managed.join("source_ref.json"),
            &json!({
                "schemaVersion": 1,
                "origin": "plex",
                "managedByApp": true,
                "localPath": cached_file.to_string_lossy()
            }),
        )
        .expect("sr managed");

        assert!(resolve_reveal_target_in_dir(&root, t_managed).is_err());
        assert!(resolve_reveal_target_in_dir(&root, "../etc").is_err());

        let summaries = list_tracks_in_dir(&root).expect("summaries");
        let local_sum = summaries.iter().find(|s| s.track_id == t_local).unwrap();
        let managed_sum = summaries.iter().find(|s| s.track_id == t_managed).unwrap();
        assert_eq!(
            local_sum.local_source_path.as_deref(),
            Some(local_file.to_string_lossy().as_ref())
        );
        assert_eq!(managed_sum.local_source_path, None);

        let _ = fs::remove_dir_all(&root);
    }
}

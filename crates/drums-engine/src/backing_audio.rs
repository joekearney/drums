use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const LOOP_CROSSFADE_SEC: f64 = 0.005;

/// Immutable decoded stereo audio buffer (interleaved `[L0, R0, L1, R1, ...]`).
/// Decoded off the real-time thread so the CoreAudio IOProc performs zero allocations and zero disk I/O.
#[derive(Debug)]
pub struct DecodedStem {
    pub sample_rate: f64,
    pub frames: usize,
    pub interleaved_stereo: Vec<f32>,
}

impl DecodedStem {
    pub fn duration_sec(&self) -> f64 {
        if self.sample_rate <= 0.0 {
            0.0
        } else {
            self.frames as f64 / self.sample_rate
        }
    }

    #[inline]
    pub fn sample_stereo_linear(&self, track_time_sec: f64) -> (f32, f32) {
        if self.frames == 0 || track_time_sec < 0.0 || self.sample_rate <= 0.0 {
            return (0.0, 0.0);
        }
        let pos = track_time_sec * self.sample_rate;
        let max_idx = (self.frames - 1) as f64;
        if pos >= max_idx {
            if pos >= self.frames as f64 {
                return (0.0, 0.0);
            }
            let base = (self.frames - 1) * 2;
            return (self.interleaved_stereo[base], self.interleaved_stereo[base + 1]);
        }
        let i0 = pos.floor() as usize;
        let frac = (pos - i0 as f64) as f32;
        let b0 = i0 * 2;
        let b1 = (i0 + 1) * 2;
        let l = self.interleaved_stereo[b0] * (1.0 - frac) + self.interleaved_stereo[b1] * frac;
        let r =
            self.interleaved_stereo[b0 + 1] * (1.0 - frac) + self.interleaved_stereo[b1 + 1] * frac;
        (l, r)
    }
}

/// Decodes FLAC, WAV, AAC/M4A, or MP3 audio files off the RT thread into interleaved stereo `f32`.
pub fn decode_audio_file(path: &Path) -> Result<Arc<DecodedStem>, String> {
    decode_audio_file_with_progress(path, |_| {})
}

/// Decodes an audio file off the RT thread, reporting monotonic `0.0..=1.0` progress.
pub fn decode_audio_file_with_progress<F>(
    path: &Path,
    mut on_progress: F,
) -> Result<Arc<DecodedStem>, String>
where
    F: FnMut(f64),
{
    let file_len_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let file = File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("Failed to probe {}: {e}", path.display()))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| format!("No decodable audio track in {}", path.display()))?;

    let track_id = track.id;
    let sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| format!("Missing sample rate in {}", path.display()))? as f64;
    let total_frames = track.codec_params.n_frames.unwrap_or(0);

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Failed to create decoder for {}: {e}", path.display()))?;

    let mut interleaved_stereo = Vec::<f32>::new();
    if total_frames > 0 {
        interleaved_stereo.reserve((total_frames as usize).saturating_mul(2));
    }
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut packet_count = 0u64;
    let mut last_reported = -1.0_f64;
    let mut approx_bytes_read = 0u64;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(err)) if err.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(_) => break,
        };
        if packet.track_id() != track_id {
            continue;
        }
        approx_bytes_read = approx_bytes_read.saturating_add(packet.buf().len() as u64);
        packet_count = packet_count.wrapping_add(1);
        let decoded = match decoder.decode(&packet) {
            Ok(buf) => buf,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        };

        let spec = *decoded.spec();
        let channels = spec.channels.count();
        let capacity = decoded.capacity() as u64;
        if sample_buf.is_none() || sample_buf.as_ref().map(|b| b.capacity()).unwrap_or(0) < decoded.capacity() * channels {
            sample_buf = Some(SampleBuffer::<f32>::new(capacity, spec));
        }
        if let Some(buf) = sample_buf.as_mut() {
            buf.copy_interleaved_ref(decoded);
            let samples = buf.samples();
            if channels == 1 {
                interleaved_stereo.reserve(samples.len() * 2);
                for &s in samples {
                    interleaved_stereo.push(s);
                    interleaved_stereo.push(s);
                }
            } else if channels == 2 {
                interleaved_stereo.extend_from_slice(samples);
            } else if channels > 2 {
                let n_frames = samples.len() / channels;
                interleaved_stereo.reserve(n_frames * 2);
                for f in 0..n_frames {
                    let base = f * channels;
                    let mut l = 0.0_f32;
                    let mut r = 0.0_f32;
                    let mut nl = 0usize;
                    let mut nr = 0usize;
                    for c in 0..channels {
                        if c % 2 == 0 {
                            l += samples[base + c];
                            nl += 1;
                        } else {
                            r += samples[base + c];
                            nr += 1;
                        }
                    }
                    interleaved_stereo.push(if nl > 0 { l / nl as f32 } else { 0.0 });
                    interleaved_stereo.push(if nr > 0 { r / nr as f32 } else { l / nl.max(1) as f32 });
                }
            }
        }

        if packet_count % 32 == 0 {
            let p = if total_frames > 0 {
                ((interleaved_stereo.len() / 2) as f64 / total_frames as f64).clamp(0.0, 0.99)
            } else if file_len_bytes > 0 {
                (approx_bytes_read as f64 / file_len_bytes as f64).clamp(0.0, 0.99)
            } else {
                0.0
            };
            if p - last_reported >= 0.02 {
                last_reported = p;
                on_progress(p);
            }
        }
    }

    on_progress(1.0);
    let frames = interleaved_stereo.len() / 2;
    Ok(Arc::new(DecodedStem {
        sample_rate,
        frames,
        interleaved_stereo,
    }))
}

#[derive(Debug, Clone, Default)]
pub struct BackingStems {
    pub original: Option<Arc<DecodedStem>>,
    pub no_drums: Option<Arc<DecodedStem>>,
    pub drums: Option<Arc<DecodedStem>>,
}

impl BackingStems {
    pub fn sample_mixed(&self, track_time_sec: f64, mix: &BackingStemMix) -> (f32, f32) {
        let mut l = 0.0_f32;
        let mut r = 0.0_f32;
        if mix.original > 0.0 {
            if let Some(stem) = &self.original {
                let (sl, sr) = stem.sample_stereo_linear(track_time_sec);
                l += sl * mix.original;
                r += sr * mix.original;
            }
        }
        if mix.no_drums > 0.0 {
            if let Some(stem) = &self.no_drums {
                let (sl, sr) = stem.sample_stereo_linear(track_time_sec);
                l += sl * mix.no_drums;
                r += sr * mix.no_drums;
            }
        }
        if mix.drums > 0.0 {
            if let Some(stem) = &self.drums {
                let (sl, sr) = stem.sample_stereo_linear(track_time_sec);
                l += sl * mix.drums;
                r += sr * mix.drums;
            }
        }
        (l, r)
    }

    pub fn max_duration_sec(&self) -> f64 {
        [&self.original, &self.no_drums, &self.drums]
            .into_iter()
            .flatten()
            .map(|s| s.duration_sec())
            .fold(0.0_f64, f64::max)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingStemMix {
    pub original: f32,
    pub no_drums: f32,
    pub drums: f32,
    pub click: f32,
}

impl Default for BackingStemMix {
    fn default() -> Self {
        Self {
            original: 0.0,
            no_drums: 1.0,
            drums: 0.0,
            click: 0.8,
        }
    }
}

impl BackingStemMix {
    pub fn clamped(self) -> Self {
        let c = |v: f32| if v.is_finite() { v.clamp(0.0, 1.5) } else { 0.0 };
        Self {
            original: c(self.original),
            no_drums: c(self.no_drums),
            drums: c(self.drums),
            click: c(self.click),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingLoopRange {
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingClickStyle {
    pub accent_downbeat: bool,
    pub mute_in_flagged_silence: bool,
    pub volume: f64,
    pub muted: bool,
}

impl Default for BackingClickStyle {
    fn default() -> Self {
        Self {
            accent_downbeat: false,
            mute_in_flagged_silence: true,
            volume: 0.8,
            muted: false,
        }
    }
}

/// Zero-allocation stereo block renderer with linear resampling and 5 ms loop crossfade.
/// Advances `track_time_sec` in place by `playback_rate / output_sample_rate` per output frame.
pub fn render_backing_stereo_block(
    stems: &BackingStems,
    mix: &BackingStemMix,
    loop_range: Option<BackingLoopRange>,
    track_time_sec: &mut f64,
    playback_rate: f64,
    output_sample_rate: f64,
    out_left: &mut [f32],
    out_right: &mut [f32],
) {
    let n = out_left.len().min(out_right.len());
    out_left[..n].fill(0.0);
    out_right[..n].fill(0.0);
    if n == 0 || output_sample_rate <= 0.0 {
        return;
    }

    let dt = playback_rate / output_sample_rate;
    let valid_loop = loop_range.filter(|lr| lr.end_sec > lr.start_sec + 0.02);

    for i in 0..n {
        let mut t = *track_time_sec;
        if let Some(lr) = valid_loop {
            if t >= lr.end_sec {
                let span = lr.end_sec - lr.start_sec;
                t = lr.start_sec + ((t - lr.start_sec) % span);
            }
            let (mut l, mut r) = stems.sample_mixed(t, mix);
            let dist_to_end = lr.end_sec - t;
            if dist_to_end < LOOP_CROSSFADE_SEC {
                let alpha = (1.0 - dist_to_end / LOOP_CROSSFADE_SEC).clamp(0.0, 1.0) as f32;
                let (wl, wr) = stems.sample_mixed(lr.start_sec + (LOOP_CROSSFADE_SEC - dist_to_end), mix);
                l = l * (1.0 - alpha) + wl * alpha;
                r = r * (1.0 - alpha) + wr * alpha;
            }
            out_left[i] = l;
            out_right[i] = r;
            *track_time_sec = t + dt;
        } else {
            let (l, r) = stems.sample_mixed(t, mix);
            out_left[i] = l;
            out_right[i] = r;
            *track_time_sec = t + dt;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_test_wav_16(path: &Path, sr: u32, samples: &[i16]) {
        let data_bytes = (samples.len() * 2) as u32;
        let mut f = File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&(36 + data_bytes).to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&sr.to_le_bytes()).unwrap();
        f.write_all(&(sr * 2).to_le_bytes()).unwrap();
        f.write_all(&2u16.to_le_bytes()).unwrap();
        f.write_all(&16u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_bytes.to_le_bytes()).unwrap();
        for &s in samples {
            f.write_all(&s.to_le_bytes()).unwrap();
        }
    }

    #[test]
    fn symphonia_decodes_wav_and_renders_with_loop_crossfade() {
        let dir = std::env::temp_dir().join(format!("drums-audio-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        let sr = 44_100u32;
        let samples: Vec<i16> = (0..sr as usize)
            .map(|i| ((i as f64 / sr as f64 * 440.0 * std::f64::consts::TAU).sin() * 16_000.0) as i16)
            .collect();
        write_test_wav_16(&wav, sr, &samples);

        let stem = decode_audio_file(&wav).unwrap();
        assert_eq!(stem.frames, sr as usize);
        assert!((stem.sample_rate - 44_100.0).abs() < 1.0);
        let _ = std::fs::remove_dir_all(&dir);

        let stems = BackingStems {
            no_drums: Some(stem),
            ..Default::default()
        };
        let mix = BackingStemMix::default();
        let mut t = 0.498;
        let mut l = vec![0.0_f32; 256];
        let mut r = vec![0.0_f32; 256];
        render_backing_stereo_block(
            &stems,
            &mix,
            Some(BackingLoopRange {
                start_sec: 0.1,
                end_sec: 0.5,
            }),
            &mut t,
            1.0,
            48_000.0,
            &mut l,
            &mut r,
        );
        assert!(t >= 0.1 && t < 0.2, "expected loop wrap, got t={t}");
        let peak = l.iter().map(|s| s.abs()).fold(0.0_f32, f32::max);
        assert!(peak > 0.2);

        // Pre-song negative count-in emits silence
        let mut neg_t = -0.5;
        render_backing_stereo_block(&stems, &mix, None, &mut neg_t, 1.0, 48_000.0, &mut l, &mut r);
        assert!(l.iter().all(|&s| s == 0.0));
    }
}

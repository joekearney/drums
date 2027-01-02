//! Self-contained end-to-end tests exercising the full audio pipeline:
//!   WAV on disk -> symphonia decode -> DrumsEngine/RtCommand -> multi-block process_block()
//!   -> 16-channel interleaved CoreAudio output buffer (backing + click + routing + stretch).
//!
//! All audio fixtures are synthesized in a temporary directory and cleaned up on drop.

use std::f64::consts::PI;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::*;
use crate::backing_audio::decode_audio_file_with_progress;
use crate::beat_map::{
    BeatMapBeatDto, BeatMapDownbeatInfoDto, BeatMapGridInfoDto, BeatMapV1Dto,
};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFixtureDir {
    path: PathBuf,
}

impl TempFixtureDir {
    fn new(label: &str) -> Self {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "drums-e2e-{label}-{}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp fixture dir");
        Self { path }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempFixtureDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_pcm16_stereo_wav(path: &Path, sample_rate: u32, interleaved_stereo: &[f32]) {
    let data_bytes = (interleaved_stereo.len() * 2) as u32;
    let riff_size = 36 + data_bytes;
    let byte_rate = sample_rate * 2 * 2;
    let mut f = File::create(path).expect("create pcm16 wav");
    f.write_all(b"RIFF").unwrap();
    f.write_all(&riff_size.to_le_bytes()).unwrap();
    f.write_all(b"WAVE").unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
    f.write_all(&2u16.to_le_bytes()).unwrap(); // stereo
    f.write_all(&sample_rate.to_le_bytes()).unwrap();
    f.write_all(&byte_rate.to_le_bytes()).unwrap();
    f.write_all(&4u16.to_le_bytes()).unwrap(); // block align
    f.write_all(&16u16.to_le_bytes()).unwrap(); // bits per sample
    f.write_all(b"data").unwrap();
    f.write_all(&data_bytes.to_le_bytes()).unwrap();
    for &s in interleaved_stereo {
        let q = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        f.write_all(&q.to_le_bytes()).unwrap();
    }
}

fn write_pcm24_stereo_wav(path: &Path, sample_rate: u32, interleaved_stereo: &[f32]) {
    let data_bytes = (interleaved_stereo.len() * 3) as u32;
    let riff_size = 36 + data_bytes;
    let byte_rate = sample_rate * 2 * 3;
    let mut f = File::create(path).expect("create pcm24 wav");
    f.write_all(b"RIFF").unwrap();
    f.write_all(&riff_size.to_le_bytes()).unwrap();
    f.write_all(b"WAVE").unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
    f.write_all(&2u16.to_le_bytes()).unwrap(); // stereo
    f.write_all(&sample_rate.to_le_bytes()).unwrap();
    f.write_all(&byte_rate.to_le_bytes()).unwrap();
    f.write_all(&6u16.to_le_bytes()).unwrap(); // block align
    f.write_all(&24u16.to_le_bytes()).unwrap(); // bits per sample
    f.write_all(b"data").unwrap();
    f.write_all(&data_bytes.to_le_bytes()).unwrap();
    for &s in interleaved_stereo {
        let q = (s.clamp(-1.0, 1.0) * 8_388_607.0).round() as i32;
        let bytes = q.to_le_bytes();
        f.write_all(&bytes[..3]).unwrap();
    }
}

fn make_tone_stereo(sr: u32, duration_sec: f64, freq_hz: f64, amp: f32) -> Vec<f32> {
    let frames = (sr as f64 * duration_sec).round() as usize;
    let mut buf = Vec::with_capacity(frames * 2);
    for i in 0..frames {
        let s = (2.0 * PI * freq_hz * (i as f64 / sr as f64)).sin() as f32 * amp;
        buf.push(s);
        buf.push(s);
    }
    buf
}

fn make_impulse_stereo(sr: u32, duration_sec: f64, beat_times_sec: &[f64]) -> Vec<f32> {
    let frames = (sr as f64 * duration_sec).round() as usize;
    let mut buf = vec![0.0_f32; frames * 2];
    for &t in beat_times_sec {
        let center = (t * sr as f64).round() as isize;
        // 5-sample triangular pulse so STFT preserves energy cleanly.
        for k in -2..=2 {
            let idx = center + k;
            if idx >= 0 && (idx as usize) < frames {
                let w = ((1.0 - (k.abs() as f32) / 3.0) * 0.85).max(0.0);
                let u = idx as usize;
                buf[u * 2] += w;
                buf[u * 2 + 1] += w;
            }
        }
    }
    buf
}

fn goertzel_magnitude(samples: &[f32], sr: f64, target_hz: f64) -> f64 {
    let n = samples.len();
    if n == 0 {
        return 0.0;
    }
    let omega = 2.0 * PI * target_hz / sr;
    let coeff = 2.0 * omega.cos();
    let mut s1 = 0.0_f64;
    let mut s2 = 0.0_f64;
    for (i, &x) in samples.iter().enumerate() {
        // Hann window reduces spectral leakage on arbitrary buffer lengths.
        let win = 0.5 * (1.0 - (2.0 * PI * i as f64 / n as f64).cos());
        let s0 = (x as f64) * win + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
    }
    let power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
    power.max(0.0).sqrt()
}

fn find_peak_time_sec(samples: &[f32], sr: f64, center_sec: f64, half_window_sec: f64) -> (f64, f32) {
    let start = ((center_sec - half_window_sec).max(0.0) * sr) as usize;
    let end = (((center_sec + half_window_sec) * sr) as usize).min(samples.len());
    let mut peak_idx = start;
    let mut peak_val = 0.0_f32;
    for (i, &s) in samples[start..end].iter().enumerate() {
        let a = s.abs();
        if a > peak_val {
            peak_val = a;
            peak_idx = start + i;
        }
    }
    (peak_idx as f64 / sr, peak_val)
}

fn make_beat_map_dto(beat_times_sec: &[f64], duration_sec: f64, median_bpm: f64) -> BeatMapV1Dto {
    BeatMapV1Dto {
        schema_version: 1,
        id: "bm-e2e".into(),
        track_id: "trk-e2e".into(),
        revision: 1,
        duration_sec,
        global_offset_ms: 0.0,
        grid_info: BeatMapGridInfoDto { median_bpm },
        downbeat_info: BeatMapDownbeatInfoDto { meter: 4 },
        time_signatures: vec![],
        beats: beat_times_sec
            .iter()
            .enumerate()
            .map(|(i, &t)| BeatMapBeatDto {
                time_sec: t,
                confidence: 1.0,
                is_downbeat: i % 4 == 0,
                bar_index: (i / 4) as i64,
                beat_in_bar: (i % 4) as i64,
            })
            .collect(),
        flagged_regions: vec![],
    }
}

fn render_blocks(
    rt: &mut RtRenderState,
    queues: &RtSharedQueues,
    num_channels: usize,
    sample_rate: f64,
    total_frames: usize,
    block_frames: usize,
) -> Vec<Vec<f32>> {
    let mut per_channel = vec![vec![0.0_f32; total_frames]; num_channels];
    let mut scratch = vec![0.0_f32; block_frames * num_channels];
    let mut rendered = 0usize;
    let timebase = MachTimebase::new(0, 1, 1);

    while rendered < total_frames {
        let n = block_frames.min(total_frames - rendered);
        let len = n * num_channels;
        scratch[..len].fill(0.0);
        let mut descs = [DrumsAudioBufferDesc {
            data: scratch.as_mut_ptr(),
            num_channels: num_channels as u32,
            num_frames: n as u32,
        }];
        let output_ht = timebase.engine_ms_to_host_time((rendered as f64 / sample_rate) * 1000.0);
        rt.process_block(queues, &mut descs, sample_rate, output_ht, 2.0);
        for f in 0..n {
            for ch in 0..num_channels {
                per_channel[ch][rendered + f] = scratch[f * num_channels + ch];
            }
        }
        rendered += n;
    }
    per_channel
}

#[test]
fn e2e_pitch_and_speed_across_sample_rate_matrix() {
    let dir = TempFixtureDir::new("matrix");
    let beat_times = [0.5_f64, 1.0, 1.5, 2.0];
    let duration = 2.8_f64;

    let tone_44k = dir.file("tone_44k_24b.wav");
    let beat_44k = dir.file("beat_44k_24b.wav");
    let tone_96k = dir.file("tone_96k_16b.wav");
    let beat_96k = dir.file("beat_96k_16b.wav");
    write_pcm24_stereo_wav(&tone_44k, 44_100, &make_tone_stereo(44_100, duration, 440.0, 0.5));
    write_pcm24_stereo_wav(&beat_44k, 44_100, &make_impulse_stereo(44_100, duration, &beat_times));
    write_pcm16_stereo_wav(&tone_96k, 96_000, &make_tone_stereo(96_000, duration, 440.0, 0.5));
    write_pcm16_stereo_wav(&beat_96k, 96_000, &make_impulse_stereo(96_000, duration, &beat_times));

    // Verify monotonic decode progress ending at 1.0.
    let mut progress_vals = Vec::new();
    let decoded_tone_44k = decode_audio_file_with_progress(&tone_44k, |p| progress_vals.push(p))
        .expect("decode 44k 24-bit tone");
    assert!(!progress_vals.is_empty());
    assert_eq!(*progress_vals.last().unwrap(), 1.0);
    for w in progress_vals.windows(2) {
        assert!(w[1] >= w[0], "non-monotonic progress: {:?}", progress_vals);
    }
    let decoded_beat_44k = decode_audio_file_with_progress(&beat_44k, |_| {}).unwrap();
    let decoded_tone_96k = decode_audio_file_with_progress(&tone_96k, |_| {}).unwrap();
    let decoded_beat_96k = decode_audio_file_with_progress(&beat_96k, |_| {}).unwrap();

    let matrix = [
        ("44k->44k", 44_100.0, Arc::clone(&decoded_tone_44k), Arc::clone(&decoded_beat_44k)),
        ("44k->48k", 48_000.0, Arc::clone(&decoded_tone_44k), Arc::clone(&decoded_beat_44k)),
        ("44k->96k", 96_000.0, Arc::clone(&decoded_tone_44k), Arc::clone(&decoded_beat_44k)),
        ("96k->44k", 44_100.0, Arc::clone(&decoded_tone_96k), Arc::clone(&decoded_beat_96k)),
    ];

    let dto = make_beat_map_dto(&beat_times, duration, 120.0);
    let mix = BackingStemMix {
        original: 0.0,
        no_drums: 1.0,
        drums: 0.0,
        click: 0.8,
    };
    let click_style = BackingClickStyle {
        accent_downbeat: false,
        mute_in_flagged_silence: false,
        volume: 0.8,
        muted: false,
    };

    for (label, out_sr, tone_stem, beat_stem) in matrix {
        for &rate in &[0.75_f64, 1.0, 1.25] {
            // 1. Pitch verification (Goertzel DFT must strongly peak at 440 Hz, not shifted freqs).
            let mut rt_tone = RtRenderState::new(
                MachTimebase::new(0, 1, 1),
                ChannelAssignment::Stereo { left: 2, right: 3 },
                out_sr,
            );
            let q_tone = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
            let tl = BeatMapTimeline::from_dto(&dto, rate).unwrap();
            let _ = q_tone.cmd_tx.push(RtCommand::BackingLoad {
                timeline: Box::new(tl),
                stems: BackingStems { no_drums: Some(Arc::clone(&tone_stem)), ..Default::default() },
                mix,
                click_style,
                start_track_sec: 0.0,
            });
            let _ = q_tone.cmd_tx.push(RtCommand::BackingStart {
                start_engine_ms: 0.0,
                start_track_sec: 0.0,
                backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
                click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
            });
            let out_tone = render_blocks(&mut rt_tone, &q_tone, 16, out_sr, (1.2 * out_sr) as usize, 512);
            let seg = &out_tone[0][(0.3 * out_sr) as usize..(1.0 * out_sr) as usize];
            let mag_440 = goertzel_magnitude(seg, out_sr, 440.0);
            for &wrong_hz in &[330.0, 404.25, 478.9, 550.0] {
                let mag_wrong = goertzel_magnitude(seg, out_sr, wrong_hz);
                assert!(
                    mag_440 > mag_wrong * 10.0,
                    "[{label} rate={rate}] pitch leak: mag(440)={mag_440:.1} vs mag({wrong_hz})={mag_wrong:.1}"
                );
            }
            // Unused channels 4..15 strictly zero; Click ch 2 == ch 3.
            for ch in 4..16 {
                assert!(out_tone[ch].iter().all(|&s| s == 0.0), "[{label}] expected silence on ch {ch}");
            }
            assert_eq!(out_tone[2], out_tone[3], "[{label}] click stereo pair must match");

            // 2. Beat alignment verification (backing impulse vs CoreAudio click vs BeatMap).
            let mut rt_beat = RtRenderState::new(
                MachTimebase::new(0, 1, 1),
                ChannelAssignment::Stereo { left: 2, right: 3 },
                out_sr,
            );
            let q_beat = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
            let tl_b = BeatMapTimeline::from_dto(&dto, rate).unwrap();
            let _ = q_beat.cmd_tx.push(RtCommand::BackingLoad {
                timeline: Box::new(tl_b),
                stems: BackingStems { no_drums: Some(Arc::clone(&beat_stem)), ..Default::default() },
                mix,
                click_style,
                start_track_sec: 0.0,
            });
            let _ = q_beat.cmd_tx.push(RtCommand::BackingStart {
                start_engine_ms: 0.0,
                start_track_sec: 0.0,
                backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
                click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
            });
            let total_out_frames = ((2.2 / rate) * out_sr) as usize;
            let out_beat = render_blocks(&mut rt_beat, &q_beat, 16, out_sr, total_out_frames, 512);

            for &bt in &[0.5_f64, 1.0, 1.5] {
                let expected = bt / rate;
                let (backing_t, backing_pk) = find_peak_time_sec(&out_beat[0], out_sr, expected, 0.08);
                let (click_t, click_pk) = find_peak_time_sec(&out_beat[2], out_sr, expected, 0.08);
                assert!(backing_pk > 0.1, "[{label} rate={rate}] missing backing peak at {bt}s");
                assert!(click_pk > 0.1, "[{label} rate={rate}] missing click peak at {bt}s");
                let backing_err_ms = (backing_t - expected) * 1000.0;
                let click_err_ms = (click_t - expected) * 1000.0;
                let skew_ms = (backing_t - click_t) * 1000.0;
                assert!(
                    backing_err_ms.abs() <= 3.0,
                    "[{label} rate={rate}] backing err {backing_err_ms:.2} ms at {bt}s"
                );
                assert!(
                    click_err_ms.abs() <= 3.0,
                    "[{label} rate={rate}] click err {click_err_ms:.2} ms at {bt}s"
                );
                assert!(
                    skew_ms.abs() <= 3.0,
                    "[{label} rate={rate}] backing/click skew {skew_ms:.2} ms at {bt}s"
                );
            }
        }
    }
}

#[test]
fn e2e_variable_tempo_beatmap_tracks_accelerando_click_and_backing() {
    let dir = TempFixtureDir::new("var-tempo");
    // Accelerando: intervals shrink 0.545s (~110 BPM) -> 0.500s (120) -> 0.462s (~130 BPM).
    let beat_times = [0.40_f64, 0.945, 1.445, 1.907, 2.340];
    let wav = dir.file("accel_44k.wav");
    write_pcm24_stereo_wav(&wav, 44_100, &make_impulse_stereo(44_100, 2.9, &beat_times));
    let stem = decode_audio_file_with_progress(&wav, |_| {}).unwrap();

    let out_sr = 48_000.0;
    let rate = 0.90;
    let dto = make_beat_map_dto(&beat_times, 2.9, 120.0);
    let tl = BeatMapTimeline::from_dto(&dto, rate).unwrap();

    let mut rt = RtRenderState::new(
        MachTimebase::new(0, 1, 1),
        ChannelAssignment::Stereo { left: 2, right: 3 },
        out_sr,
    );
    let queues = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
        timeline: Box::new(tl),
        stems: BackingStems { no_drums: Some(stem), ..Default::default() },
        mix: BackingStemMix { original: 0.0, no_drums: 1.0, drums: 0.0, click: 0.8 },
        click_style: BackingClickStyle {
            accent_downbeat: false,
            mute_in_flagged_silence: false,
            volume: 0.8,
            muted: false,
        },
        start_track_sec: 0.0,
    });
    let _ = queues.cmd_tx.push(RtCommand::BackingStart {
        start_engine_ms: 0.0,
        start_track_sec: 0.0,
        backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
        click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
    });

    let out = render_blocks(&mut rt, &queues, 4, out_sr, ((2.5 / rate) * out_sr) as usize, 512);
    for &bt in &beat_times[..4] {
        let expected = bt / rate;
        let (b_t, b_pk) = find_peak_time_sec(&out[0], out_sr, expected, 0.08);
        let (c_t, c_pk) = find_peak_time_sec(&out[2], out_sr, expected, 0.08);
        assert!(b_pk > 0.1 && c_pk > 0.1, "missing peaks at accel beat {bt}s");
        assert!(
            ((b_t - expected) * 1000.0).abs() <= 3.0,
            "backing drifted from accel beat {bt}s"
        );
        assert!(
            ((c_t - expected) * 1000.0).abs() <= 3.0,
            "click drifted from accel beat {bt}s"
        );
    }
}

#[test]
fn e2e_primary_first_load_and_background_stem_swap() {
    let dir = TempFixtureDir::new("stem-swap");
    let nd_path = dir.file("no_drums.wav");
    let orig_path = dir.file("original.wav");
    let dr_path = dir.file("drums.wav");
    write_pcm16_stereo_wav(&nd_path, 44_100, &make_tone_stereo(44_100, 1.5, 440.0, 0.5));
    write_pcm16_stereo_wav(&orig_path, 44_100, &make_tone_stereo(44_100, 1.5, 660.0, 0.5));
    write_pcm16_stereo_wav(&dr_path, 44_100, &make_tone_stereo(44_100, 1.5, 880.0, 0.5));

    let dto = make_beat_map_dto(&[0.5, 1.0], 1.5, 120.0);
    let engine = DrumsEngine::new();
    let events = Arc::new(Mutex::new(Vec::<BackingLoadProgressDto>::new()));
    let events_cb = Arc::clone(&events);

    let res = engine
        .backing_load_with_progress(
            BackingLoadRequest {
                beat_map_json: serde_json::to_string(&dto).unwrap(),
                original_path: Some(orig_path.to_string_lossy().into_owned()),
                no_drums_path: Some(nd_path.to_string_lossy().into_owned()),
                drums_path: Some(dr_path.to_string_lossy().into_owned()),
                playback_rate: Some(1.0),
                stem_mix: Some(BackingStemMix {
                    original: 0.0,
                    no_drums: 1.0,
                    drums: 0.0,
                    click: 0.8,
                }),
                click_style: Some(BackingClickStyle::default()),
                start_track_sec: Some(0.0),
            },
            move |ev| {
                events_cb.lock().unwrap().push(ev);
            },
        )
        .expect("backing_load_with_progress");
    assert!(res.has_no_drums && res.has_original && res.has_drums);

    // Wait up to 3s for background parallel decode of secondary stems.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let done = events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.ready_to_play && !e.secondary_loading);
        if done {
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for secondary stems");
        std::thread::sleep(Duration::from_millis(10));
    }

    let staged_stems = {
        let a = engine.audio.lock().unwrap();
        let staged = a.backing_staged.as_ref().expect("staged backing track");
        assert!(staged.1.no_drums.is_some());
        assert!(staged.1.original.is_some());
        assert!(staged.1.drums.is_some());
        staged.1.clone()
    };

    // Switch live mix from no_drums (440 Hz) to original (660 Hz) and verify rendered audio switches.
    let out_sr = 48_000.0;
    let mut rt = RtRenderState::new(
        MachTimebase::new(0, 1, 1),
        ChannelAssignment::Stereo { left: 2, right: 3 },
        out_sr,
    );
    let queues = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
    let tl = BeatMapTimeline::from_dto(&dto, 1.0).unwrap();
    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
        timeline: Box::new(tl),
        stems: BackingStems { no_drums: staged_stems.no_drums.clone(), ..Default::default() },
        mix: BackingStemMix { original: 0.0, no_drums: 1.0, drums: 0.0, click: 0.0 },
        click_style: BackingClickStyle::default(),
        start_track_sec: 0.0,
    });
    let _ = queues.cmd_tx.push(RtCommand::BackingUpdateStems(staged_stems));
    let _ = queues.cmd_tx.push(RtCommand::BackingSetStemMix(BackingStemMix {
        original: 1.0,
        no_drums: 0.0,
        drums: 0.0,
        click: 0.0,
    }));
    let _ = queues.cmd_tx.push(RtCommand::BackingStart {
        start_engine_ms: 0.0,
        start_track_sec: 0.0,
        backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
        click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
    });

    let out = render_blocks(&mut rt, &queues, 4, out_sr, (1.0 * out_sr) as usize, 512);
    let seg = &out[0][(0.3 * out_sr) as usize..(0.9 * out_sr) as usize];
    assert!(
        goertzel_magnitude(seg, out_sr, 660.0) > goertzel_magnitude(seg, out_sr, 440.0) * 10.0,
        "expected switched original stem at 660 Hz"
    );
}

#[test]
fn e2e_live_rate_change_mid_stream_stays_finite_and_in_tune() {
    let dir = TempFixtureDir::new("live-rate");
    let wav = dir.file("tone_440.wav");
    write_pcm24_stereo_wav(&wav, 44_100, &make_tone_stereo(44_100, 3.5, 440.0, 0.5));
    let stem = decode_audio_file_with_progress(&wav, |_| {}).unwrap();

    let out_sr = 48_000.0;
    let dto = make_beat_map_dto(&[0.5, 1.0, 1.5, 2.0, 2.5, 3.0], 3.5, 120.0);
    let mut rt = RtRenderState::new(
        MachTimebase::new(0, 1, 1),
        ChannelAssignment::Stereo { left: 2, right: 3 },
        out_sr,
    );
    let queues = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
        timeline: Box::new(BeatMapTimeline::from_dto(&dto, 1.0).unwrap()),
        stems: BackingStems { no_drums: Some(stem), ..Default::default() },
        mix: BackingStemMix { original: 0.0, no_drums: 1.0, drums: 0.0, click: 0.0 },
        click_style: BackingClickStyle::default(),
        start_track_sec: 0.0,
    });
    let _ = queues.cmd_tx.push(RtCommand::BackingStart {
        start_engine_ms: 0.0,
        start_track_sec: 0.0,
        backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
        click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
    });

    let block = 512usize;
    let mut all_l = Vec::new();
    for step in 0..160 {
        if step == 40 {
            let _ = queues.cmd_tx.push(RtCommand::BackingSetRate(0.80));
        } else if step == 80 {
            let _ = queues.cmd_tx.push(RtCommand::BackingSetRate(1.15));
        } else if step == 120 {
            let _ = queues.cmd_tx.push(RtCommand::BackingSetRate(1.0));
        }
        let mut scratch = vec![0.0_f32; block * 4];
        let mut descs = [DrumsAudioBufferDesc {
            data: scratch.as_mut_ptr(),
            num_channels: 4,
            num_frames: block as u32,
        }];
        rt.process_block(&queues, &mut descs, out_sr, (step * block) as u64, 2.0);
        for f in 0..block {
            let l = scratch[f * 4];
            let r = scratch[f * 4 + 1];
            assert!(l.is_finite() && r.is_finite(), "non-finite sample at step {step}");
            assert!(l.abs() < 2.0 && r.abs() < 2.0, "runaway amplitude at step {step}: {l}");
            all_l.push(l);
        }
    }

    let tail = &all_l[all_l.len() - (0.3 * out_sr) as usize..];
    assert!(
        goertzel_magnitude(tail, out_sr, 440.0) > goertzel_magnitude(tail, out_sr, 352.0) * 10.0,
        "expected pitch to stay at 440 Hz after live rate transitions"
    );
}

#[test]
fn e2e_mono_click_and_custom_channel_routing_isolation() {
    let dir = TempFixtureDir::new("routing");
    let wav = dir.file("tone_440.wav");
    write_pcm16_stereo_wav(&wav, 48_000, &make_tone_stereo(48_000, 1.0, 440.0, 0.5));
    let stem = decode_audio_file_with_progress(&wav, |_| {}).unwrap();

    let out_sr = 48_000.0;
    let dto = make_beat_map_dto(&[0.0, 0.5], 1.0, 120.0);
    let mut rt = RtRenderState::new(
        MachTimebase::new(0, 1, 1),
        ChannelAssignment::Mono { channel: 2 },
        out_sr,
    );
    let queues = RtSharedQueues { cmd_tx: SpscQueue::new(), evt_rx: SpscQueue::new() };
    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
        timeline: Box::new(BeatMapTimeline::from_dto(&dto, 1.0).unwrap()),
        stems: BackingStems { no_drums: Some(stem), ..Default::default() },
        mix: BackingStemMix { original: 0.0, no_drums: 1.0, drums: 0.0, click: 0.8 },
        click_style: BackingClickStyle {
            accent_downbeat: false,
            mute_in_flagged_silence: false,
            volume: 0.8,
            muted: false,
        },
        start_track_sec: 0.0,
    });
    let _ = queues.cmd_tx.push(RtCommand::BackingStart {
        start_engine_ms: 0.0,
        start_track_sec: 0.0,
        backing_assignment: ChannelAssignment::Stereo { left: 4, right: 5 },
        click_assignment: ChannelAssignment::Mono { channel: 2 },
    });

    let out = render_blocks(&mut rt, &queues, 16, out_sr, 4_096, 512);
    let backing_pk_l = out[4].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    let backing_pk_r = out[5].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    let click_pk = out[2].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    assert!(backing_pk_l > 0.1 && backing_pk_r > 0.1, "expected backing on ch 4/5");
    assert!(click_pk > 0.1, "expected mono click on ch 2");

    for ch in 0..16 {
        if ch == 2 || ch == 4 || ch == 5 {
            continue;
        }
        assert!(
            out[ch].iter().all(|&s| s == 0.0),
            "expected zero bleed on unassigned channel {ch}"
        );
    }
}

#[test]
fn count_in_preroll_emits_clicks_before_zero_even_with_intro_silence_flag() {
    use crate::beat_map::BeatMapFlaggedRegionDto;

    let out_sr = 48_000.0;
    let dir = TempFixtureDir::new("count_in_preroll");
    let wav = dir.file("tone_48k.wav");
    write_pcm16_stereo_wav(&wav, 48_000, &make_tone_stereo(48_000, 2.0, 440.0, 0.5));
    let stem = decode_audio_file_with_progress(&wav, |_| {}).expect("decode wav");

    // 120 BPM (0.5 s/beat), first beat at 0.0 s, 1 bar count-in starts at -2.0 s.
    let mut dto = make_beat_map_dto(&[0.0, 0.5, 1.0, 1.5, 2.0, 2.5], 3.0, 120.0);
    dto.flagged_regions.push(BeatMapFlaggedRegionDto {
        kind: "intro_silence".to_string(),
        start_sec: 0.0,
        end_sec: 2.0,
    });
    let tl = BeatMapTimeline::from_dto(&dto, 1.0).expect("timeline");
    let mut rt = RtRenderState::new(
        MachTimebase::new(0, 1, 1),
        ChannelAssignment::Stereo { left: 2, right: 3 },
        out_sr,
    );
    let queues = RtSharedQueues {
        cmd_tx: SpscQueue::new(),
        evt_rx: SpscQueue::new(),
    };

    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
        timeline: Box::new(tl),
        stems: BackingStems {
            original: None,
            no_drums: Some(stem),
            drums: None,
        },
        mix: BackingStemMix {
            original: 0.0,
            no_drums: 0.8,
            drums: 0.0,
            click: 0.9,
        },
        click_style: BackingClickStyle {
            accent_downbeat: false,
            mute_in_flagged_silence: true,
            volume: 1.0,
            muted: false,
        },
        start_track_sec: -2.0,
    });
    let _ = queues.cmd_tx.push(RtCommand::BackingStart {
        start_engine_ms: 0.0,
        start_track_sec: -2.0,
        backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
        click_assignment: ChannelAssignment::Stereo { left: 2, right: 3 },
    });

    // Render 1.8 s (< 2.0 s pre-roll): must contain click audio and ZERO backing audio.
    let out_pre = render_blocks(&mut rt, &queues, 16, out_sr, 86_400, 512);
    let pre_backing_pk = out_pre[0].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    let pre_click_pk = out_pre[2].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    assert!(pre_click_pk > 0.1, "expected count-in click audio during t < 0, got {pre_click_pk}");
    assert!(pre_backing_pk < 1e-4, "expected backing audio silent during t < 0, got {pre_backing_pk}");

    // Render remaining 1.0 s (past t = 0.0 s) and verify backing audio starts cleanly.
    let out_post = render_blocks(&mut rt, &queues, 16, out_sr, 48_000, 512);
    let post_backing_pk = out_post[0].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    assert!(post_backing_pk > 0.1, "expected backing audio after count-in ends, got {post_backing_pk}");
}

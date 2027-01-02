//! Real-time safe, single-path stereo pitch-preserving time stretcher
//! backed by MIT-licensed `signalsmith-stretch` (header-only C++11).
//!
//! No `1.0x` bypass branch is used: crossing `1.0x` live stays glitch-free with
//! constant latency compensated automatically against `mach_absolute_time` and click.

use std::ffi::c_void;

use crate::backing_audio::{BackingLoopRange, BackingStemMix, BackingStems};

const MAX_IN_SCRATCH_FRAMES: usize = 16_384;
const LOOP_CROSSFADE_SEC: f64 = 0.005;

extern "C" {
    fn drums_stretch_create(channels: i32, sample_rate: f32) -> *mut c_void;
    fn drums_stretch_destroy(s: *mut c_void);
    fn drums_stretch_reset(s: *mut c_void);
    fn drums_stretch_input_latency(s: *const c_void) -> i32;
    fn drums_stretch_output_latency(s: *const c_void) -> i32;
    fn drums_stretch_output_seek_length(s: *const c_void, playback_rate: f64) -> i32;
    fn drums_stretch_output_seek(
        s: *mut c_void,
        in_l: *const f32,
        in_r: *const f32,
        in_frames: i32,
    );
    fn drums_stretch_process(
        s: *mut c_void,
        in_l: *const f32,
        in_r: *const f32,
        in_frames: i32,
        out_l: *mut f32,
        out_r: *mut f32,
        out_frames: i32,
    );
}

pub struct BackingTimeStretcher {
    handle: *mut c_void,
    sample_rate: f64,
    input_latency_frames: usize,
    output_latency_frames: usize,
    read_cursor_sec: f64,
    input_frac_frames: f64,
    primed: bool,
    last_rate: f64,
    in_l: Vec<f32>,
    in_r: Vec<f32>,
}

// Safety: `DrumsStretch` owns its own state and is exclusively owned by `RtState` (single RT thread).
unsafe impl Send for BackingTimeStretcher {}

impl Drop for BackingTimeStretcher {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                drums_stretch_destroy(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

impl BackingTimeStretcher {
    pub fn new(sample_rate: f64) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };
        let handle = unsafe { drums_stretch_create(2, sr as f32) };
        let (in_lat, out_lat) = if !handle.is_null() {
            unsafe {
                (
                    drums_stretch_input_latency(handle).max(0) as usize,
                    drums_stretch_output_latency(handle).max(0) as usize,
                )
            }
        } else {
            (0, 0)
        };
        Self {
            handle,
            sample_rate: sr,
            input_latency_frames: in_lat,
            output_latency_frames: out_lat,
            read_cursor_sec: 0.0,
            input_frac_frames: 0.0,
            primed: false,
            last_rate: 1.0,
            in_l: vec![0.0; MAX_IN_SCRATCH_FRAMES],
            in_r: vec![0.0; MAX_IN_SCRATCH_FRAMES],
        }
    }

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    pub fn input_latency_frames(&self) -> usize {
        self.input_latency_frames
    }

    pub fn output_latency_frames(&self) -> usize {
        self.output_latency_frames
    }

    /// Reconfigure the stretcher when the output device sample rate differs from the current rate.
    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        if !sample_rate.is_finite() || sample_rate <= 0.0 {
            return;
        }
        if (sample_rate - self.sample_rate).abs() <= 1.0 {
            return;
        }
        if !self.handle.is_null() {
            unsafe {
                drums_stretch_destroy(self.handle);
            }
        }
        let handle = unsafe { drums_stretch_create(2, sample_rate as f32) };
        let (in_lat, out_lat) = if !handle.is_null() {
            unsafe {
                (
                    drums_stretch_input_latency(handle).max(0) as usize,
                    drums_stretch_output_latency(handle).max(0) as usize,
                )
            }
        } else {
            (0, 0)
        };
        self.handle = handle;
        self.sample_rate = sample_rate;
        self.input_latency_frames = in_lat;
        self.output_latency_frames = out_lat;
        self.primed = false;
        self.input_frac_frames = 0.0;
    }

    /// Re-arm stretcher for the next audible start/seek position (zero allocations).
    pub fn reset(&mut self) {
        self.primed = false;
        self.input_frac_frames = 0.0;
        self.read_cursor_sec = 0.0;
        if !self.handle.is_null() {
            unsafe {
                drums_stretch_reset(self.handle);
            }
        }
    }

    #[inline]
    fn sample_with_loop(
        stems: &BackingStems,
        mix: &BackingStemMix,
        loop_range: Option<BackingLoopRange>,
        t: f64,
    ) -> (f32, f32) {
        let (mut l, mut r) = stems.sample_mixed(t, mix);
        if let Some(lp) = loop_range {
            if lp.end_sec > lp.start_sec + LOOP_CROSSFADE_SEC * 2.0 {
                let dist_to_end = lp.end_sec - t;
                if dist_to_end >= 0.0 && dist_to_end < LOOP_CROSSFADE_SEC {
                    let fade = (dist_to_end / LOOP_CROSSFADE_SEC) as f32;
                    let wrap_t = lp.start_sec + (LOOP_CROSSFADE_SEC - dist_to_end);
                    let (wl, wr) = stems.sample_mixed(wrap_t, mix);
                    l = l * fade + wl * (1.0 - fade);
                    r = r * fade + wr * (1.0 - fade);
                }
            }
        }
        (l, r)
    }

    /// Prime the stretcher so the very next sample emitted from `process()` aligns to `start_track_sec`.
    fn prime(&mut self, stems: &BackingStems, mix: &BackingStemMix, loop_range: Option<BackingLoopRange>, start_track_sec: f64, rate: f64) {
        let sr = self.sample_rate;
        let seek_len = if !self.handle.is_null() {
            unsafe { drums_stretch_output_seek_length(self.handle, rate).max(0) as usize }
        } else {
            0
        }
        .min(MAX_IN_SCRATCH_FRAMES);

        if self.handle.is_null() || seek_len == 0 {
            self.read_cursor_sec = start_track_sec;
            self.input_frac_frames = 0.0;
            self.last_rate = rate;
            self.primed = true;
            return;
        }

        // Fill `seek_len` frames starting directly at `start_track_sec`:
        // `outputSeek()` consumes `inputLatency()` samples to advance the internal analysis center
        // to `inputs[0]`, then pre-rolls `rate * outputLatency()` samples so `process()[0]`
        // corresponds directly to `start_track_sec`.
        let pre_start_sec = start_track_sec;
        for i in 0..seek_len {
            let mut t = pre_start_sec + (i as f64 / sr);
            if let Some(lp) = loop_range {
                if lp.end_sec > lp.start_sec + LOOP_CROSSFADE_SEC * 2.0 && t >= lp.end_sec {
                    let len = lp.end_sec - lp.start_sec;
                    t = lp.start_sec + (t - lp.start_sec).rem_euclid(len);
                }
            }
            let (l, r) = Self::sample_with_loop(stems, mix, loop_range, t);
            self.in_l[i] = l;
            self.in_r[i] = r;
        }

        unsafe {
            drums_stretch_output_seek(
                self.handle,
                self.in_l.as_ptr(),
                self.in_r.as_ptr(),
                seek_len as i32,
            );
        }

        self.read_cursor_sec = pre_start_sec + (seek_len as f64 / sr);
        if let Some(lp) = loop_range {
            if lp.end_sec > lp.start_sec + LOOP_CROSSFADE_SEC * 2.0 && self.read_cursor_sec >= lp.end_sec {
                let len = lp.end_sec - lp.start_sec;
                self.read_cursor_sec = lp.start_sec + (self.read_cursor_sec - lp.start_sec).rem_euclid(len);
            }
        }
        self.input_frac_frames = 0.0;
        self.last_rate = rate;
        self.primed = true;
    }

    /// Render `out_l.len()` stereo samples through the single pitch-preserving stretcher path.
    /// Zero heap allocations. Advances `*track_time_sec` (wrapping on `loop_range`) so
    /// the audible output at `out_l[0]` corresponds to the initial `*track_time_sec`.
    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        stems: &BackingStems,
        mix: &BackingStemMix,
        loop_range: Option<BackingLoopRange>,
        track_time_sec: &mut f64,
        playback_rate: f64,
        sample_rate: f64,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let out_frames = out_l.len().min(out_r.len());
        if out_frames == 0 || !sample_rate.is_finite() || sample_rate <= 0.0 {
            return;
        }
        if (sample_rate - self.sample_rate).abs() > 1.0 {
            self.set_sample_rate(sample_rate);
        }
        let rate = playback_rate.clamp(0.5, 1.25);

        if !self.primed {
            self.prime(stems, mix, loop_range, *track_time_sec, rate);
        }

        let desired_in = self.input_frac_frames + (out_frames as f64) * rate;
        let in_frames = (desired_in.floor() as usize).min(MAX_IN_SCRATCH_FRAMES);
        self.input_frac_frames = (desired_in - in_frames as f64).max(0.0);

        let sr = self.sample_rate;
        let dt_in = 1.0 / sr;
        let valid_loop = loop_range.filter(|lp| lp.end_sec > lp.start_sec + LOOP_CROSSFADE_SEC * 2.0);

        for i in 0..in_frames {
            let mut t = self.read_cursor_sec;
            if let Some(lp) = valid_loop {
                if t >= lp.end_sec {
                    let len = lp.end_sec - lp.start_sec;
                    t = lp.start_sec + (t - lp.start_sec).rem_euclid(len);
                    self.read_cursor_sec = t;
                }
            }
            let (l, r) = Self::sample_with_loop(stems, mix, valid_loop, t);
            self.in_l[i] = l;
            self.in_r[i] = r;
            self.read_cursor_sec += dt_in;
            if let Some(lp) = valid_loop {
                if self.read_cursor_sec >= lp.end_sec {
                    let len = lp.end_sec - lp.start_sec;
                    self.read_cursor_sec = lp.start_sec + (self.read_cursor_sec - lp.start_sec).rem_euclid(len);
                }
            }
        }

        if !self.handle.is_null() {
            unsafe {
                drums_stretch_process(
                    self.handle,
                    self.in_l.as_ptr(),
                    self.in_r.as_ptr(),
                    in_frames as i32,
                    out_l.as_mut_ptr(),
                    out_r.as_mut_ptr(),
                    out_frames as i32,
                );
            }
        } else {
            out_l[..out_frames].fill(0.0);
            out_r[..out_frames].fill(0.0);
        }

        // Advance audible track time cursor in lockstep with click & playhead.
        *track_time_sec += (out_frames as f64 / sr) * rate;
        if let Some(lp) = valid_loop {
            if *track_time_sec >= lp.end_sec {
                let len = lp.end_sec - lp.start_sec;
                *track_time_sec = lp.start_sec + (*track_time_sec - lp.start_sec).rem_euclid(len);
            }
        }
        self.last_rate = rate;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backing_audio::DecodedStem;
    use std::f64::consts::PI;
    use std::sync::Arc;

    fn make_impulse_stem(sr: f64, duration_sec: f64, impulse_times: &[f64]) -> BackingStems {
        let frames = (sr * duration_sec) as usize;
        let mut buf = vec![0.0_f32; frames * 2];
        for &t in impulse_times {
            let center = (t * sr).round() as isize;
            // Short 5-sample Hann-like pulse so STFT preserves energy cleanly.
            for k in -2..=2 {
                let idx = center + k;
                if idx >= 0 && (idx as usize) < frames {
                    let w = (1.0 - (k.abs() as f32) / 3.0).max(0.0);
                    let u = idx as usize;
                    buf[u * 2] = w;
                    buf[u * 2 + 1] = w;
                }
            }
        }
        BackingStems {
            no_drums: Some(Arc::new(DecodedStem {
                sample_rate: sr,
                frames,
                interleaved_stereo: buf,
            })),
            ..Default::default()
        }
    }

    fn make_sine_stem(sr: f64, duration_sec: f64, freq_hz: f64) -> BackingStems {
        let frames = (sr * duration_sec) as usize;
        let mut buf = vec![0.0_f32; frames * 2];
        for i in 0..frames {
            let s = (2.0 * PI * freq_hz * (i as f64 / sr)).sin() as f32 * 0.5;
            buf[i * 2] = s;
            buf[i * 2 + 1] = s;
        }
        BackingStems {
            no_drums: Some(Arc::new(DecodedStem {
                sample_rate: sr,
                frames,
                interleaved_stereo: buf,
            })),
            ..Default::default()
        }
    }

    fn estimate_freq_zero_crossings(samples: &[f32], sr: f64) -> f64 {
        let mut crossings = 0usize;
        let mut first = None;
        let mut last = 0usize;
        for i in 1..samples.len() {
            if samples[i - 1] <= 0.0 && samples[i] > 0.0 {
                if first.is_none() {
                    first = Some(i as f64);
                }
                last = i;
                crossings += 1;
            }
        }
        let Some(f0) = first else { return 0.0 };
        if crossings < 2 || last as f64 <= f0 {
            return 0.0;
        }
        let periods = (crossings - 1) as f64;
        let dur_sec = (last as f64 - f0) / sr;
        periods / dur_sec
    }

    #[test]
    fn preserves_impulse_timing_alignment_across_rates() {
        let sr = 48_000.0;
        let impulses = [0.5, 1.0, 1.5];
        let stems = make_impulse_stem(sr, 2.5, &impulses);
        let mix = BackingStemMix::default();

        for &rate in &[1.0_f64, 0.75, 1.25] {
            let mut stretcher = BackingTimeStretcher::new(sr);
            let mut track_t = 0.0_f64;
            let total_out_sec = 2.0 / rate;
            let total_out_frames = (total_out_sec * sr) as usize;
            let block = 512usize;
            let mut rendered_l = vec![0.0_f32; total_out_frames];
            let mut out_l = [0.0_f32; 512];
            let mut out_r = [0.0_f32; 512];

            let mut cursor = 0usize;
            while cursor < total_out_frames {
                let n = block.min(total_out_frames - cursor);
                stretcher.render(&stems, &mix, None, &mut track_t, rate, sr, &mut out_l[..n], &mut out_r[..n]);
                rendered_l[cursor..cursor + n].copy_from_slice(&out_l[..n]);
                cursor += n;
            }

            for &imp_t in &impulses {
                let expected_out_sec = imp_t / rate;
                let win_start = ((expected_out_sec - 0.12).max(0.0) * sr) as usize;
                let win_end = ((expected_out_sec + 0.12) * sr).min(total_out_frames as f64) as usize;
                let mut peak_idx = win_start;
                let mut peak_val = 0.0_f32;
                for (i, &s) in rendered_l[win_start..win_end].iter().enumerate() {
                    let a = s.abs();
                    if a > peak_val {
                        peak_val = a;
                        peak_idx = win_start + i;
                    }
                }
                let actual_out_sec = peak_idx as f64 / sr;
                let err_ms = (actual_out_sec - expected_out_sec) * 1000.0;
                assert!(
                    peak_val > 0.1,
                    "missing impulse peak at rate={rate}, imp={imp_t}s (peak={peak_val})"
                );
                assert!(
                    err_ms.abs() <= 2.5,
                    "impulse alignment error {err_ms:.2} ms at rate={rate}, imp={imp_t}s (actual={actual_out_sec:.4}s, expected={expected_out_sec:.4}s)"
                );
            }
        }
    }

    #[test]
    fn preserves_440hz_pitch_at_075x_and_125x() {
        let sr = 48_000.0;
        let stems = make_sine_stem(sr, 2.5, 440.0);
        let mix = BackingStemMix::default();

        for &rate in &[0.75_f64, 1.0, 1.25] {
            let mut stretcher = BackingTimeStretcher::new(sr);
            let mut track_t = 0.0_f64;
            let total_out_frames = (1.2 * sr) as usize;
            let mut rendered = vec![0.0_f32; total_out_frames];
            let mut out_l = [0.0_f32; 512];
            let mut out_r = [0.0_f32; 512];
            let mut cursor = 0usize;
            while cursor < total_out_frames {
                let n = 512.min(total_out_frames - cursor);
                stretcher.render(&stems, &mix, None, &mut track_t, rate, sr, &mut out_l[..n], &mut out_r[..n]);
                rendered[cursor..cursor + n].copy_from_slice(&out_l[..n]);
                cursor += n;
            }
            // Analyze steady-state middle segment (skip initial transient).
            let start = (0.3 * sr) as usize;
            let end = (1.0 * sr) as usize;
            let hz = estimate_freq_zero_crossings(&rendered[start..end], sr);
            assert!(
                (hz - 440.0).abs() <= 8.0,
                "expected ~440 Hz at rate={rate}, got {hz:.2} Hz"
            );
        }
    }

    #[test]
    fn remains_finite_and_bounded_across_seek_and_loop_wrap() {
        let sr = 48_000.0;
        let stems = make_sine_stem(sr, 3.0, 220.0);
        let mix = BackingStemMix::default();
        let lp = Some(BackingLoopRange {
            start_sec: 0.5,
            end_sec: 1.0,
        });
        let mut stretcher = BackingTimeStretcher::new(sr);
        let mut track_t = 0.6_f64;
        let mut out_l = [0.0_f32; 256];
        let mut out_r = [0.0_f32; 256];
        for i in 0..200 {
            if i == 100 {
                track_t = 0.7;
                stretcher.reset();
            }
            stretcher.render(&stems, &mix, lp, &mut track_t, 0.85, sr, &mut out_l, &mut out_r);
            for (&l, &r) in out_l.iter().zip(out_r.iter()) {
                assert!(l.is_finite() && r.is_finite(), "NaN/Inf in stretched output");
                assert!(l.abs() < 2.0 && r.abs() < 2.0, "runaway amplitude: {l}, {r}");
            }
        }
        assert!(track_t >= 0.5 && track_t < 1.0);
    }

    #[test]
    fn preserves_pitch_and_timing_across_mismatched_stem_and_output_sample_rates() {
        let stem_sr = 44_100.0;
        let impulses = [0.5, 1.0, 1.5];
        let impulse_stems = make_impulse_stem(stem_sr, 2.5, &impulses);
        let sine_stems = make_sine_stem(stem_sr, 2.5, 440.0);
        let mix = BackingStemMix::default();

        for &out_sr in &[44_100.0_f64, 48_000.0, 96_000.0] {
            for &rate in &[1.0_f64, 0.75] {
                // Intentionally initialize at 48 kHz to verify dynamic rate matching works too.
                let mut stretcher = BackingTimeStretcher::new(48_000.0);
                let mut track_t = 0.0_f64;
                let total_out_frames = ((2.0 / rate) * out_sr) as usize;
                let mut rendered_imp = vec![0.0_f32; total_out_frames];
                let mut out_l = [0.0_f32; 512];
                let mut out_r = [0.0_f32; 512];
                let mut cursor = 0usize;
                while cursor < total_out_frames {
                    let n = 512.min(total_out_frames - cursor);
                    stretcher.render(
                        &impulse_stems,
                        &mix,
                        None,
                        &mut track_t,
                        rate,
                        out_sr,
                        &mut out_l[..n],
                        &mut out_r[..n],
                    );
                    rendered_imp[cursor..cursor + n].copy_from_slice(&out_l[..n]);
                    cursor += n;
                }
                for &imp_t in &impulses {
                    let expected_out_sec = imp_t / rate;
                    let win_start = ((expected_out_sec - 0.12).max(0.0) * out_sr) as usize;
                    let win_end =
                        ((expected_out_sec + 0.12) * out_sr).min(total_out_frames as f64) as usize;
                    let mut peak_idx = win_start;
                    let mut peak_val = 0.0_f32;
                    for (i, &s) in rendered_imp[win_start..win_end].iter().enumerate() {
                        if s.abs() > peak_val {
                            peak_val = s.abs();
                            peak_idx = win_start + i;
                        }
                    }
                    let actual_out_sec = peak_idx as f64 / out_sr;
                    let err_ms = (actual_out_sec - expected_out_sec) * 1000.0;
                    assert!(
                        err_ms.abs() <= 2.5,
                        "timing error {err_ms:.2} ms for stem={stem_sr} out={out_sr} rate={rate} imp={imp_t}s"
                    );
                }

                let mut sine_stretcher = BackingTimeStretcher::new(out_sr);
                let mut sine_t = 0.0_f64;
                let sine_frames = (1.2 * out_sr) as usize;
                let mut rendered_sine = vec![0.0_f32; sine_frames];
                cursor = 0;
                while cursor < sine_frames {
                    let n = 512.min(sine_frames - cursor);
                    sine_stretcher.render(
                        &sine_stems,
                        &mix,
                        None,
                        &mut sine_t,
                        rate,
                        out_sr,
                        &mut out_l[..n],
                        &mut out_r[..n],
                    );
                    rendered_sine[cursor..cursor + n].copy_from_slice(&out_l[..n]);
                    cursor += n;
                }
                let start = (0.3 * out_sr) as usize;
                let end = (1.0 * out_sr) as usize;
                let hz = estimate_freq_zero_crossings(&rendered_sine[start..end], out_sr);
                assert!(
                    (hz - 440.0).abs() <= 8.0,
                    "expected ~440 Hz for stem={stem_sr} out={out_sr} rate={rate}, got {hz:.2} Hz"
                );
            }
        }
    }
}

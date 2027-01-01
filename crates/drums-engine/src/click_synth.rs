use std::f64::consts::TAU;

use crate::timeline::BeatAccent;

const MAX_ACTIVE_VOICES: usize = 8;
const ATTACK_SEC: f64 = 0.0015;
const ENV_FLOOR: f64 = 0.0001;
const TEST_TONE_FREQ_HZ: f64 = 660.0;
const TEST_TONE_DURATION_SEC: f64 = 0.6;
const TEST_TONE_FADE_SEC: f64 = 0.015;
const TEST_TONE_GAIN: f64 = 0.30;

#[derive(Debug, Clone, Copy)]
struct ClickVoiceParams {
    freq_hz: f64,
    gain: f64,
    decay_sec: f64,
    triangle: bool,
}

fn voice_params(accent: BeatAccent, accent_downbeat: bool) -> ClickVoiceParams {
    let sound_accent = match accent {
        BeatAccent::Downbeat | BeatAccent::Secondary if !accent_downbeat => BeatAccent::Beat,
        other => other,
    };
    match sound_accent {
        BeatAccent::Downbeat => ClickVoiceParams {
            freq_hz: 1480.0,
            gain: 0.90,
            decay_sec: 0.036,
            triangle: true,
        },
        BeatAccent::Secondary => ClickVoiceParams {
            freq_hz: 1100.0,
            gain: 0.72,
            decay_sec: 0.032,
            triangle: false,
        },
        BeatAccent::Beat => ClickVoiceParams {
            freq_hz: 880.0,
            gain: 0.62,
            decay_sec: 0.030,
            triangle: false,
        },
        BeatAccent::Subdivision => ClickVoiceParams {
            freq_hz: 660.0,
            gain: 0.30,
            decay_sec: 0.022,
            triangle: false,
        },
    }
}

#[derive(Debug, Clone, Copy)]
struct ActiveVoice {
    start_delay_frames: usize,
    elapsed_frames: usize,
    total_frames: usize,
    attack_frames: usize,
    freq_hz: f64,
    peak_gain: f64,
    decay_sec: f64,
    triangle: bool,
    phase: f64,
}

#[derive(Debug, Clone, Copy)]
struct TestToneVoice {
    elapsed_frames: usize,
    total_frames: usize,
    fade_frames: usize,
    phase: f64,
}

/// Zero-allocation real-time metronome click and test-tone synthesizer matching `WebAudioClock`.
#[derive(Debug, Clone)]
pub struct ClickSynthState {
    voices: [Option<ActiveVoice>; MAX_ACTIVE_VOICES],
    test_tone: Option<TestToneVoice>,
}

impl Default for ClickSynthState {
    fn default() -> Self {
        Self::new()
    }
}

impl ClickSynthState {
    pub const fn new() -> Self {
        Self {
            voices: [None; MAX_ACTIVE_VOICES],
            test_tone: None,
        }
    }

    pub fn clear(&mut self) {
        self.voices = [None; MAX_ACTIVE_VOICES];
        self.test_tone = None;
    }

    pub fn is_test_tone_active(&self) -> bool {
        self.test_tone.is_some()
    }

    pub fn has_active_voices(&self) -> bool {
        self.test_tone.is_some() || self.voices.iter().any(|v| v.is_some())
    }

    pub fn trigger_click(
        &mut self,
        accent: BeatAccent,
        accent_downbeat: bool,
        volume: f64,
        muted: bool,
        sample_rate: f64,
        start_delay_frames: usize,
    ) {
        if muted || volume <= 0.0 || !sample_rate.is_finite() || sample_rate <= 0.0 {
            return;
        }
        let params = voice_params(accent, accent_downbeat);
        let peak_gain = (params.gain * volume.clamp(0.0, 1.0)).max(ENV_FLOOR);
        let total_frames = ((params.decay_sec * sample_rate).ceil() as usize).max(1);
        let attack_frames = ((ATTACK_SEC * sample_rate).round() as usize).max(1);

        let voice = ActiveVoice {
            start_delay_frames,
            elapsed_frames: 0,
            total_frames,
            attack_frames,
            freq_hz: params.freq_hz,
            peak_gain,
            decay_sec: params.decay_sec,
            triangle: params.triangle,
            phase: 0.0,
        };

        // Insert into an empty slot, or steal the furthest-along voice.
        let mut target_slot = 0;
        let mut max_elapsed = 0;
        for (idx, slot) in self.voices.iter().enumerate() {
            match slot {
                None => {
                    target_slot = idx;
                    break;
                }
                Some(existing) => {
                    if existing.elapsed_frames >= max_elapsed {
                        max_elapsed = existing.elapsed_frames;
                        target_slot = idx;
                    }
                }
            }
        }
        self.voices[target_slot] = Some(voice);
    }

    pub fn trigger_test_tone(&mut self, sample_rate: f64) {
        if !sample_rate.is_finite() || sample_rate <= 0.0 {
            return;
        }
        let total_frames = ((TEST_TONE_DURATION_SEC * sample_rate).round() as usize).max(1);
        let fade_frames = ((TEST_TONE_FADE_SEC * sample_rate).round() as usize).max(1);
        self.test_tone = Some(TestToneVoice {
            elapsed_frames: 0,
            total_frames,
            fade_frames: fade_frames.min(total_frames / 2),
            phase: 0.0,
        });
    }

    /// Renders active clicks and test tone additively into `out` (zero-filled by caller or cleared here).
    pub fn render_mono(&mut self, out: &mut [f32], sample_rate: f64) {
        out.fill(0.0);
        if !sample_rate.is_finite() || sample_rate <= 0.0 {
            return;
        }

        for slot in &mut self.voices {
            if let Some(voice) = slot.as_mut() {
                for sample in out.iter_mut() {
                    if voice.start_delay_frames > 0 {
                        voice.start_delay_frames -= 1;
                        continue;
                    }
                    if voice.elapsed_frames >= voice.total_frames {
                        *slot = None;
                        break;
                    }
                    let t_sec = voice.elapsed_frames as f64 / sample_rate;
                    // Exponential pitch drop matching WebAudioClock (freq -> freq * 0.65).
                    let pitch_ratio = 0.65_f64.powf((t_sec / voice.decay_sec).min(1.0));
                    let inst_freq = voice.freq_hz * pitch_ratio;

                    let env = if voice.elapsed_frames < voice.attack_frames {
                        let frac = voice.elapsed_frames as f64 / voice.attack_frames as f64;
                        ENV_FLOOR + (voice.peak_gain - ENV_FLOOR) * frac
                    } else {
                        let rem_sec = (voice.total_frames - voice.attack_frames) as f64 / sample_rate;
                        let dt = (voice.elapsed_frames - voice.attack_frames) as f64 / sample_rate;
                        let ratio = (ENV_FLOOR / voice.peak_gain).max(1e-6);
                        voice.peak_gain * ratio.powf((dt / rem_sec.max(1e-6)).min(1.0))
                    };

                    let wave = if voice.triangle {
                        triangle_wave(voice.phase)
                    } else {
                        (voice.phase * TAU).sin()
                    };

                    *sample += (wave * env) as f32;
                    voice.phase = (voice.phase + inst_freq / sample_rate).fract();
                    voice.elapsed_frames += 1;
                }
                if let Some(v) = slot.as_ref() {
                    if v.elapsed_frames >= v.total_frames {
                        *slot = None;
                    }
                }
            }
        }

        if let Some(tone) = self.test_tone.as_mut() {
            for sample in out.iter_mut() {
                if tone.elapsed_frames >= tone.total_frames {
                    self.test_tone = None;
                    break;
                }
                let fade = if tone.elapsed_frames < tone.fade_frames {
                    tone.elapsed_frames as f64 / tone.fade_frames as f64
                } else if tone.total_frames - tone.elapsed_frames <= tone.fade_frames {
                    (tone.total_frames - tone.elapsed_frames) as f64 / tone.fade_frames as f64
                } else {
                    1.0
                };
                *sample += ((tone.phase * TAU).sin() * TEST_TONE_GAIN * fade) as f32;
                tone.phase = (tone.phase + TEST_TONE_FREQ_HZ / sample_rate).fract();
                tone.elapsed_frames += 1;
            }
            if let Some(t) = self.test_tone.as_ref() {
                if t.elapsed_frames >= t.total_frames {
                    self.test_tone = None;
                }
            }
        }
    }
}

#[inline]
fn triangle_wave(phase_01: f64) -> f64 {
    let p = phase_01.fract();
    if p < 0.25 {
        p * 4.0
    } else if p < 0.75 {
        2.0 - p * 4.0
    } else {
        p * 4.0 - 4.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_offset_precision_and_decay() {
        let mut synth = ClickSynthState::new();
        let sr = 48_000.0;
        synth.trigger_click(BeatAccent::Beat, false, 0.8, false, sr, 100);
        let mut buf = vec![0.0_f32; 256];
        synth.render_mono(&mut buf, sr);

        for &s in &buf[..100] {
            assert_eq!(s, 0.0);
        }
        let peak = buf[100..].iter().map(|s| s.abs()).fold(0.0_f32, f32::max);
        assert!(peak > 0.1, "expected audible click energy, got {peak}");

        // Render past decay (36 ms = 1728 frames)
        let mut tail = vec![0.0_f32; 4096];
        synth.render_mono(&mut tail, sr);
        assert!(!synth.has_active_voices());
    }

    #[test]
    fn mute_produces_silence() {
        let mut synth = ClickSynthState::new();
        synth.trigger_click(BeatAccent::Downbeat, true, 1.0, true, 48_000.0, 0);
        let mut buf = vec![0.0_f32; 512];
        synth.render_mono(&mut buf, 48_000.0);
        assert!(buf.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn test_tone_runs_600ms_and_stops() {
        let mut synth = ClickSynthState::new();
        let sr = 48_000.0;
        synth.trigger_test_tone(sr);
        assert!(synth.is_test_tone_active());

        let mut first = vec![0.0_f32; 1024];
        synth.render_mono(&mut first, sr);
        let peak = first.iter().map(|s| s.abs()).fold(0.0_f32, f32::max);
        assert!(peak > 0.15);

        let mut total_rendered = 1024;
        let mut chunk = vec![0.0_f32; 1024];
        while synth.is_test_tone_active() && total_rendered < 60_000 {
            synth.render_mono(&mut chunk, sr);
            total_rendered += chunk.len();
        }
        assert!(!synth.is_test_tone_active());
        assert!(total_rendered >= 28_800 && total_rendered <= 30_000);
    }
}

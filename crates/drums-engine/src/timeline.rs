use serde::{Deserialize, Serialize};

pub const MIN_BPM: f64 = 30.0;
pub const MAX_BPM: f64 = 300.0;
pub const DEFAULT_BPM: f64 = 120.0;
pub const MAX_TEMPO_SEGMENTS: usize = 256;

pub fn clamp_bpm(bpm: f64) -> f64 {
    if !bpm.is_finite() {
        return DEFAULT_BPM;
    }
    let rounded = (bpm * 10.0).round() / 10.0;
    rounded.clamp(MIN_BPM, MAX_BPM)
}

pub fn clamp_subdivision(sub: u8) -> u8 {
    sub.clamp(1, 4)
}

pub fn clamp_volume(volume: f64) -> f64 {
    if !volume.is_finite() {
        return 0.8;
    }
    volume.clamp(0.0, 1.0)
}

pub fn clamp_manual_offset_ms(offset_ms: f64) -> f64 {
    if !offset_ms.is_finite() {
        return 0.0;
    }
    offset_ms.clamp(-250.0, 250.0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimeSignature {
    pub numerator: u8,
    pub denominator: u8,
}

impl Default for TimeSignature {
    fn default() -> Self {
        Self {
            numerator: 4,
            denominator: 4,
        }
    }
}

impl TimeSignature {
    pub fn sanitized(self) -> Self {
        let numerator = match self.numerator {
            3 | 4 | 5 | 6 => self.numerator,
            _ => 4,
        };
        let denominator = match self.denominator {
            4 | 8 => self.denominator,
            _ => 4,
        };
        Self {
            numerator,
            denominator,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BeatAccent {
    Downbeat,
    Secondary,
    Beat,
    Subdivision,
}

pub fn classify_beat_accent(
    beat_in_bar: u8,
    subdivision_index: u8,
    time_signature: TimeSignature,
) -> BeatAccent {
    if subdivision_index > 0 {
        return BeatAccent::Subdivision;
    }
    if beat_in_bar == 1 {
        return BeatAccent::Downbeat;
    }
    if time_signature.numerator == 6 && time_signature.denominator == 8 && beat_in_bar == 4 {
        return BeatAccent::Secondary;
    }
    BeatAccent::Beat
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoSegment {
    pub start_engine_ms: f64,
    pub start_beat: f64,
    pub bpm: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BeatSnapshot {
    pub is_running: bool,
    pub beat_position: f64,
    pub bar_index: i64,
    pub beat_in_bar: f64,
    pub bpm: f64,
    pub beat_duration_ms: f64,
    pub time_signature: TimeSignature,
}

/// Allocation-free piecewise-linear tempo timeline matching `src/core/clock/beatTimeline.ts`.
#[derive(Debug, Clone)]
pub struct BeatTimeline {
    segments: [TempoSegment; MAX_TEMPO_SEGMENTS],
    segment_count: usize,
    running: bool,
    bpm: f64,
    time_signature: TimeSignature,
}

impl Default for BeatTimeline {
    fn default() -> Self {
        Self::new()
    }
}

impl BeatTimeline {
    pub const fn new() -> Self {
        Self {
            segments: [TempoSegment {
                start_engine_ms: 0.0,
                start_beat: 0.0,
                bpm: DEFAULT_BPM,
            }; MAX_TEMPO_SEGMENTS],
            segment_count: 0,
            running: false,
            bpm: DEFAULT_BPM,
            time_signature: TimeSignature {
                numerator: 4,
                denominator: 4,
            },
        }
    }

    pub fn start(&mut self, start_engine_ms: f64, bpm: f64, time_signature: TimeSignature) {
        self.bpm = clamp_bpm(bpm);
        self.time_signature = time_signature.sanitized();
        self.segments[0] = TempoSegment {
            start_engine_ms,
            start_beat: 0.0,
            bpm: self.bpm,
        };
        self.segment_count = 1;
        self.running = true;
    }

    pub fn stop(&mut self) {
        self.running = false;
    }

    pub fn is_running(&self) -> bool {
        self.running
    }

    pub fn bpm(&self) -> f64 {
        self.bpm
    }

    pub fn time_signature(&self) -> TimeSignature {
        self.time_signature
    }

    pub fn set_time_signature(&mut self, ts: TimeSignature) {
        self.time_signature = ts.sanitized();
    }

    /// Inserts a phase-preserving tempo change at `change_engine_ms`.
    /// Returns the active segment written (if running).
    pub fn set_bpm(&mut self, change_engine_ms: f64, new_bpm: f64) -> Option<TempoSegment> {
        let clamped = clamp_bpm(new_bpm);
        self.bpm = clamped;
        if !self.running || self.segment_count == 0 {
            return None;
        }
        let last_idx = self.segment_count - 1;
        let last = self.segments[last_idx];
        if change_engine_ms <= last.start_engine_ms {
            let updated = TempoSegment {
                start_engine_ms: last.start_engine_ms,
                start_beat: last.start_beat,
                bpm: clamped,
            };
            self.segments[last_idx] = updated;
            return Some(updated);
        }
        let beat_at_change =
            last.start_beat + ((change_engine_ms - last.start_engine_ms) / 60_000.0) * last.bpm;
        let next = TempoSegment {
            start_engine_ms: change_engine_ms,
            start_beat: beat_at_change,
            bpm: clamped,
        };
        if self.segment_count < MAX_TEMPO_SEGMENTS {
            self.segments[self.segment_count] = next;
            self.segment_count += 1;
        } else {
            // Shift oldest out while keeping timeline continuous.
            for i in 1..MAX_TEMPO_SEGMENTS {
                self.segments[i - 1] = self.segments[i];
            }
            self.segments[MAX_TEMPO_SEGMENTS - 1] = next;
        }
        Some(next)
    }

    pub fn beat_at_timestamp(&self, ts_ms: f64, manual_offset_ms: f64) -> BeatSnapshot {
        let effective_ts = ts_ms - manual_offset_ms;
        let numerator = self.time_signature.numerator.max(1) as f64;
        if self.segment_count == 0 {
            return BeatSnapshot {
                is_running: self.running,
                beat_position: 0.0,
                bar_index: 0,
                beat_in_bar: 1.0,
                bpm: self.bpm,
                beat_duration_ms: 60_000.0 / clamp_bpm(self.bpm),
                time_signature: self.time_signature,
            };
        }

        let mut active = self.segments[0];
        for i in (0..self.segment_count).rev() {
            let seg = self.segments[i];
            if seg.start_engine_ms <= effective_ts {
                active = seg;
                break;
            }
        }

        let beat_position =
            active.start_beat + ((effective_ts - active.start_engine_ms) / 60_000.0) * active.bpm;
        let bar_index = (beat_position / numerator).floor() as i64;
        let raw_beat_in_bar = beat_position - (bar_index as f64) * numerator;
        BeatSnapshot {
            is_running: self.running,
            beat_position,
            bar_index,
            beat_in_bar: raw_beat_in_bar + 1.0,
            bpm: active.bpm,
            beat_duration_ms: 60_000.0 / active.bpm,
            time_signature: self.time_signature,
        }
    }

    pub fn engine_ms_for_beat(&self, beat_index: f64) -> f64 {
        if self.segment_count == 0 {
            return 0.0;
        }
        let mut active = self.segments[0];
        for i in (0..self.segment_count).rev() {
            let seg = self.segments[i];
            if seg.start_beat <= beat_index {
                active = seg;
                break;
            }
        }
        active.start_engine_ms + ((beat_index - active.start_beat) / active.bpm) * 60_000.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bpm_clamping_and_rounding() {
        assert_eq!(clamp_bpm(10.0), 30.0);
        assert_eq!(clamp_bpm(450.0), 300.0);
        assert_eq!(clamp_bpm(120.36), 120.4);
        assert_eq!(clamp_bpm(f64::NAN), DEFAULT_BPM);
    }

    #[test]
    fn six_eight_secondary_accent() {
        let ts = TimeSignature {
            numerator: 6,
            denominator: 8,
        };
        assert_eq!(classify_beat_accent(1, 0, ts), BeatAccent::Downbeat);
        assert_eq!(classify_beat_accent(4, 0, ts), BeatAccent::Secondary);
        assert_eq!(classify_beat_accent(2, 0, ts), BeatAccent::Beat);
        assert_eq!(classify_beat_accent(1, 1, ts), BeatAccent::Subdivision);
    }

    #[test]
    fn phase_preserving_bpm_change_and_manual_offset() {
        let mut tl = BeatTimeline::new();
        tl.start(1000.0, 120.0, TimeSignature::default());

        // 2 beats at 120 BPM = 1000 ms -> t = 2000 ms
        let seg = tl.set_bpm(2000.0, 60.0).unwrap();
        assert!((seg.start_beat - 2.0).abs() < 1e-9);

        // 1 beat later at 60 BPM = 3000 ms -> beat 3.0
        let snap = tl.beat_at_timestamp(3000.0, 0.0);
        assert!((snap.beat_position - 3.0).abs() < 1e-9);
        assert_eq!(snap.bpm, 60.0);

        // Pre-change hit resolves at 120 BPM
        let early = tl.beat_at_timestamp(1500.0, 0.0);
        assert!((early.beat_position - 1.0).abs() < 1e-9);
        assert_eq!(early.bpm, 120.0);

        // Manual offset +20 ms shifts effective timestamp earlier by 20 ms
        let shifted = tl.beat_at_timestamp(3020.0, 20.0);
        assert!((shifted.beat_position - 3.0).abs() < 1e-9);

        assert!((tl.engine_ms_for_beat(3.0) - 3000.0).abs() < 1e-9);
    }
}

use serde::{Deserialize, Serialize};

use crate::timeline::{classify_beat_accent, BeatAccent, TimeSignature};

pub const MIN_PLAYBACK_RATE: f64 = 0.5;
pub const MAX_PLAYBACK_RATE: f64 = 1.25;
const MIN_BEAT_INTERVAL_SEC: f64 = 0.05;

pub fn clamp_playback_rate(rate: f64) -> f64 {
    if !rate.is_finite() {
        return 1.0;
    }
    ((rate.clamp(MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE)) * 1000.0).round() / 1000.0
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapBeatDto {
    pub time_sec: f64,
    pub confidence: f64,
    pub is_downbeat: bool,
    pub bar_index: i64,
    pub beat_in_bar: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapTimeSignatureDto {
    pub start_beat_index: usize,
    pub numerator: usize,
    pub denominator: u8,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapFlaggedRegionDto {
    pub kind: String,
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapGridInfoDto {
    pub median_bpm: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapDownbeatInfoDto {
    pub meter: usize,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatMapV1Dto {
    pub schema_version: u32,
    pub id: String,
    pub track_id: String,
    pub revision: u32,
    pub duration_sec: f64,
    #[serde(default)]
    pub global_offset_ms: f64,
    pub grid_info: BeatMapGridInfoDto,
    pub downbeat_info: BeatMapDownbeatInfoDto,
    #[serde(default)]
    pub time_signatures: Vec<BeatMapTimeSignatureDto>,
    pub beats: Vec<BeatMapBeatDto>,
    #[serde(default)]
    pub flagged_regions: Vec<BeatMapFlaggedRegionDto>,
}

fn to_safe_time_signature(numerator: usize, denominator: u8) -> TimeSignature {
    let safe_num: u8 = match numerator {
        3 | 4 | 5 | 6 => numerator as u8,
        _ => 4,
    };
    let safe_den: u8 = if denominator == 8 { 8 } else { 4 };
    TimeSignature {
        numerator: safe_num,
        denominator: safe_den,
    }
}

/// Pure variable-tempo, variable-meter timeline mirroring TS `BeatMapTimeline`.
#[derive(Debug, Clone)]
pub struct BeatMapTimeline {
    beat_times_sec: Vec<f64>,
    is_downbeat: Vec<bool>,
    beat_bar_index: Vec<i64>,
    beat_in_bar: Vec<i64>,
    opening_beat_sec: f64,
    closing_beat_sec: f64,
    bar_start_beats: Vec<usize>,
    bar_beat_counts: Vec<usize>,
    bar_time_signatures: Vec<TimeSignature>,
    first_bar_beat_count: usize,
    last_bar_beat_count: usize,
    first_time_signature: TimeSignature,
    last_time_signature: TimeSignature,
    silence_ranges: Vec<(f64, f64)>,
    duration_sec: f64,
    playback_rate: f64,
}

impl BeatMapTimeline {
    pub fn from_dto(dto: &BeatMapV1Dto, playback_rate: f64) -> Result<Self, String> {
        if dto.schema_version != 1 {
            return Err(format!(
                "Unsupported BeatMap schemaVersion {} (expected 1).",
                dto.schema_version
            ));
        }
        if dto.beats.is_empty() {
            return Err("BeatMap contains no beats.".to_string());
        }

        let offset_sec = if dto.global_offset_ms.is_finite() {
            dto.global_offset_ms / 1000.0
        } else {
            0.0
        };

        let n = dto.beats.len();
        let mut beat_times_sec = Vec::with_capacity(n);
        let mut is_downbeat = Vec::with_capacity(n);
        let mut beat_bar_index = Vec::with_capacity(n);
        let mut beat_in_bar = Vec::with_capacity(n);

        for (i, b) in dto.beats.iter().enumerate() {
            let mut t = b.time_sec + offset_sec;
            if i > 0 && t <= beat_times_sec[i - 1] {
                t = beat_times_sec[i - 1] + MIN_BEAT_INTERVAL_SEC;
            }
            beat_times_sec.push(t);
            is_downbeat.push(b.is_downbeat);
            beat_bar_index.push(b.bar_index);
            beat_in_bar.push(b.beat_in_bar);
        }

        let fallback_beat_sec = if dto.grid_info.median_bpm.is_finite() && dto.grid_info.median_bpm > 0.0 {
            60.0 / dto.grid_info.median_bpm
        } else {
            0.5
        };
        let opening_beat_sec = if n >= 2 {
            (beat_times_sec[1] - beat_times_sec[0]).max(MIN_BEAT_INTERVAL_SEC)
        } else {
            fallback_beat_sec
        };
        let closing_beat_sec = if n >= 2 {
            (beat_times_sec[n - 1] - beat_times_sec[n - 2]).max(MIN_BEAT_INTERVAL_SEC)
        } else {
            fallback_beat_sec
        };

        let default_meter = dto.downbeat_info.meter.max(1);
        let default_den: u8 = if matches!(default_meter, 6 | 7 | 12) {
            8
        } else {
            4
        };
        let mut sorted_ts = if dto.time_signatures.is_empty() {
            vec![BeatMapTimeSignatureDto {
                start_beat_index: 0,
                numerator: default_meter,
                denominator: default_den,
            }]
        } else {
            dto.time_signatures.clone()
        };
        sorted_ts.sort_by_key(|t| t.start_beat_index);

        let mut bar_start_beats = Vec::new();
        let mut bar_beat_counts = Vec::new();
        let mut bar_time_signatures = Vec::new();
        let mut cur_beat = 0usize;
        let mut ts_idx = 0usize;
        let mut cur_num = sorted_ts[0].numerator.max(1);
        let mut cur_den = sorted_ts[0].denominator;
        let max_beat = n.max(cur_num);

        while cur_beat < max_beat {
            while ts_idx + 1 < sorted_ts.len() && sorted_ts[ts_idx + 1].start_beat_index <= cur_beat
            {
                ts_idx += 1;
                cur_num = sorted_ts[ts_idx].numerator.max(1);
                cur_den = sorted_ts[ts_idx].denominator;
            }
            bar_start_beats.push(cur_beat);
            bar_beat_counts.push(cur_num);
            bar_time_signatures.push(to_safe_time_signature(cur_num, cur_den));
            cur_beat += cur_num;
        }

        let silence_ranges = dto
            .flagged_regions
            .iter()
            .filter(|f| f.kind == "intro_silence" || f.kind == "trailing_silence")
            .map(|f| (f.start_sec, f.end_sec))
            .collect();

        Ok(Self {
            beat_times_sec,
            is_downbeat,
            beat_bar_index,
            beat_in_bar,
            opening_beat_sec,
            closing_beat_sec,
            first_bar_beat_count: *bar_beat_counts.first().unwrap_or(&default_meter),
            last_bar_beat_count: *bar_beat_counts.last().unwrap_or(&default_meter),
            first_time_signature: *bar_time_signatures
                .first()
                .unwrap_or(&to_safe_time_signature(default_meter, default_den)),
            last_time_signature: *bar_time_signatures
                .last()
                .unwrap_or(&to_safe_time_signature(default_meter, default_den)),
            bar_start_beats,
            bar_beat_counts,
            bar_time_signatures,
            silence_ranges,
            duration_sec: dto.duration_sec.max(0.0),
            playback_rate: clamp_playback_rate(playback_rate),
        })
    }

    pub fn playback_rate(&self) -> f64 {
        self.playback_rate
    }

    pub fn set_playback_rate(&mut self, rate: f64) {
        self.playback_rate = clamp_playback_rate(rate);
    }

    pub fn duration_sec(&self) -> f64 {
        self.duration_sec
    }

    pub fn first_beat_sec(&self) -> f64 {
        self.beat_times_sec[0]
    }

    pub fn beat_count(&self) -> usize {
        self.beat_times_sec.len()
    }

    pub fn beat_at_time_sec(&self, track_time_sec: f64) -> f64 {
        let times = &self.beat_times_sec;
        let n = times.len();
        if track_time_sec <= times[0] {
            return (track_time_sec - times[0]) / self.opening_beat_sec;
        }
        if track_time_sec >= times[n - 1] {
            return (n - 1) as f64 + (track_time_sec - times[n - 1]) / self.closing_beat_sec;
        }
        let mut lo = 0usize;
        let mut hi = n - 2;
        while lo < hi {
            let mid = (lo + hi) / 2;
            if times[mid + 1] < track_time_sec {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let t0 = times[lo];
        let t1 = times[lo + 1];
        let span = t1 - t0;
        if span <= 0.0 {
            lo as f64
        } else {
            lo as f64 + (track_time_sec - t0) / span
        }
    }

    pub fn time_sec_for_beat(&self, beat_position: f64) -> f64 {
        let times = &self.beat_times_sec;
        let n = times.len();
        if beat_position <= 0.0 {
            return times[0] + beat_position * self.opening_beat_sec;
        }
        if beat_position >= (n - 1) as f64 {
            return times[n - 1] + (beat_position - (n - 1) as f64) * self.closing_beat_sec;
        }
        let idx = beat_position.floor() as usize;
        let frac = beat_position - idx as f64;
        times[idx] + frac * (times[idx + 1] - times[idx])
    }

    pub fn beat_duration_sec_at(&self, beat_position: f64) -> f64 {
        let n = self.beat_times_sec.len();
        if n < 2 || beat_position < 0.0 {
            return self.opening_beat_sec;
        }
        if beat_position >= (n - 1) as f64 {
            return self.closing_beat_sec;
        }
        let idx = beat_position.floor() as usize;
        (self.beat_times_sec[idx + 1] - self.beat_times_sec[idx]).max(MIN_BEAT_INTERVAL_SEC)
    }

    pub fn bpm_at_beat(&self, beat_position: f64) -> f64 {
        (60.0 / self.beat_duration_sec_at(beat_position)) * self.playback_rate
    }

    pub fn bar_index_for_beat(&self, beat_position: f64) -> i64 {
        if beat_position < 0.0 {
            return (beat_position / self.first_bar_beat_count as f64).floor() as i64;
        }
        let n = self.bar_start_beats.len();
        if n == 0 {
            return (beat_position / self.first_bar_beat_count as f64).floor() as i64;
        }
        let last_start = self.bar_start_beats[n - 1];
        let last_end = last_start + self.last_bar_beat_count;
        if beat_position >= last_end as f64 {
            return (n - 1) as i64
                + ((beat_position - last_start as f64) / self.last_bar_beat_count as f64).floor()
                    as i64;
        }
        let mut lo = 0usize;
        let mut hi = n - 1;
        while lo < hi {
            let mid = (lo + hi + 1) / 2;
            if self.bar_start_beats[mid] as f64 <= beat_position {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        lo as i64
    }

    pub fn bar_start_beat(&self, bar_index: i64) -> i64 {
        if bar_index < 0 {
            return bar_index * self.first_bar_beat_count as i64;
        }
        let idx = bar_index as usize;
        let n = self.bar_start_beats.len();
        if idx < n {
            self.bar_start_beats[idx] as i64
        } else {
            let last_start = self.bar_start_beats[n - 1] as i64;
            last_start + (idx - (n - 1)) as i64 * self.last_bar_beat_count as i64
        }
    }

    pub fn beats_in_bar(&self, bar_index: i64) -> usize {
        if bar_index < 0 {
            return self.first_bar_beat_count;
        }
        let idx = bar_index as usize;
        self.bar_beat_counts
            .get(idx)
            .copied()
            .unwrap_or(self.last_bar_beat_count)
    }

    pub fn time_signature_for_bar(&self, bar_index: i64) -> TimeSignature {
        if bar_index < 0 {
            return self.first_time_signature;
        }
        let idx = bar_index as usize;
        self.bar_time_signatures
            .get(idx)
            .copied()
            .unwrap_or(self.last_time_signature)
    }

    pub fn beat_in_bar(&self, beat_position: f64) -> i64 {
        let bar = self.bar_index_for_beat(beat_position);
        let start = self.bar_start_beat(bar);
        (beat_position.floor() as i64 - start) + 1
    }

    pub fn accent_for_beat_index(&self, beat_index: i64, sub_index: u8) -> BeatAccent {
        if sub_index > 0 {
            return BeatAccent::Subdivision;
        }
        if beat_index >= 0 && (beat_index as usize) < self.is_downbeat.len() {
            let i = beat_index as usize;
            if self.is_downbeat[i] {
                return BeatAccent::Downbeat;
            }
            let ts = self.time_signature_for_bar(self.beat_bar_index[i]);
            return classify_beat_accent((self.beat_in_bar[i] + 1) as u8, 0, ts);
        }
        let bar = self.bar_index_for_beat(beat_index as f64);
        let start = self.bar_start_beat(bar);
        let bib = (beat_index - start + 1).max(1) as u8;
        classify_beat_accent(bib, 0, self.time_signature_for_bar(bar))
    }

    pub fn is_in_flagged_silence(&self, track_time_sec: f64) -> bool {
        self.silence_ranges
            .iter()
            .any(|&(s, e)| track_time_sec >= s && track_time_sec <= e)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queen_bee_dto() -> BeatMapV1Dto {
        let mut t = 1.0;
        let mut beats = Vec::new();
        for i in 0..24 {
            beats.push(BeatMapBeatDto {
                time_sec: t,
                confidence: 0.95,
                is_downbeat: i % 4 == 0,
                bar_index: (i / 4) as i64,
                beat_in_bar: (i % 4) as i64,
            });
            let bpm = 114.8 + (120.1 - 114.8) * (i as f64 / 23.0);
            t += 60.0 / bpm;
        }
        BeatMapV1Dto {
            schema_version: 1,
            id: "qb-1".into(),
            track_id: "trk-qb".into(),
            revision: 1,
            duration_sec: t + 5.0,
            global_offset_ms: 0.0,
            grid_info: BeatMapGridInfoDto { median_bpm: 117.4 },
            downbeat_info: BeatMapDownbeatInfoDto { meter: 4 },
            time_signatures: vec![
                BeatMapTimeSignatureDto {
                    start_beat_index: 0,
                    numerator: 4,
                    denominator: 4,
                },
                BeatMapTimeSignatureDto {
                    start_beat_index: 4,
                    numerator: 3,
                    denominator: 4,
                },
                BeatMapTimeSignatureDto {
                    start_beat_index: 7,
                    numerator: 4,
                    denominator: 4,
                },
            ],
            beats,
            flagged_regions: vec![BeatMapFlaggedRegionDto {
                kind: "trailing_silence".into(),
                start_sec: t + 1.0,
                end_sec: t + 5.0,
            }],
        }
    }

    #[test]
    fn round_trip_count_in_rate_and_variable_meter() {
        let dto = queen_bee_dto();
        let mut tl = BeatMapTimeline::from_dto(&dto, 1.0).unwrap();

        let neg_t = tl.time_sec_for_beat(-2.0);
        assert!(neg_t < tl.first_beat_sec());
        assert!((tl.beat_at_time_sec(neg_t) + 2.0).abs() < 1e-6);

        for k in 0..=20 {
            let b = k as f64 + 0.35;
            let ts = tl.time_sec_for_beat(b);
            assert!((tl.beat_at_time_sec(ts) - b).abs() < 1e-6);
        }

        assert_eq!(tl.bar_index_for_beat(0.0), 0);
        assert_eq!(tl.bar_index_for_beat(4.0), 1);
        assert_eq!(tl.bar_index_for_beat(7.0), 2);
        assert_eq!(tl.bar_start_beat(2), 7);
        assert_eq!(tl.time_signature_for_bar(1).numerator, 3);

        let bpm1 = tl.bpm_at_beat(0.0);
        tl.set_playback_rate(0.5);
        assert!((tl.bpm_at_beat(0.0) - bpm1 * 0.5).abs() < 0.01);

        assert!(!tl.is_in_flagged_silence(2.0));
        assert!(tl.is_in_flagged_silence(dto.duration_sec - 1.0));
    }
}

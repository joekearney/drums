use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::backing_audio::{
    decode_audio_file_with_progress, BackingClickStyle, BackingLoopRange, BackingStemMix,
    BackingStems,
};
use crate::beat_map::{clamp_playback_rate, BeatMapTimeline, BeatMapV1Dto};
use crate::click_synth::ClickSynthState;
use crate::macos::{
    list_audio_devices, mach_absolute_time, mach_timebase_info, wake_lock_acquire,
    wake_lock_release, DrumsAudioBufferDesc, MidiCallbacks, MidiPortInfoNative,
    NativeAudioDeviceListener, NativeAudioStreamHandle, NativeMidiHandle,
};
use crate::midi_framing::MidiStreamFramer;
use crate::router::{
    mix_mono_to_channels, mix_stereo_to_channels, AudioBusId, AudioBusRouter, AudioOutputDevice,
    BusRouteResolution, ChannelAssignment,
};
use crate::spsc::SpscQueue;
use crate::time_stretch::BackingTimeStretcher;
use crate::timebase::MachTimebase;
use crate::timeline::{
    clamp_bpm, clamp_manual_offset_ms, clamp_subdivision, clamp_volume, classify_beat_accent,
    BeatAccent, BeatTimeline, TempoSegment, TimeSignature, DEFAULT_BPM,
};

const START_LEAD_MS: f64 = 60.0;
const REBASE_LEAD_MS: f64 = 25.0;
const MAX_MONO_BLOCK_FRAMES: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockStartResult {
    pub start_engine_ms: f64,
    pub sample_rate: f64,
    pub hardware_latency_ms: f64,
    pub routing: BusRouteResolution,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiPortDto {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub state: String,
    #[serde(rename = "type")]
    pub port_type: String,
}

impl From<MidiPortInfoNative> for MidiPortDto {
    fn from(p: MidiPortInfoNative) -> Self {
        Self {
            id: p.id,
            name: p.name,
            manufacturer: p.manufacturer,
            state: "connected".to_string(),
            port_type: if p.is_input {
                "input".to_string()
            } else {
                "output".to_string()
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MidiIpcEvent {
    #[serde(rename_all = "camelCase")]
    Frame {
        port_id: String,
        port_name: String,
        timestamp_ms: f64,
        data: Vec<u8>,
    },
    #[serde(rename_all = "camelCase")]
    Ports {
        inputs: Vec<MidiPortDto>,
        outputs: Vec<MidiPortDto>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockDiagnosticsDto {
    pub context_state: String,
    pub sample_rate: Option<f64>,
    pub hardware_latency_ms: f64,
    pub manual_offset_ms: f64,
    pub sink_id: String,
    pub engine_now_ms: f64,
    pub timeline_start_engine_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputsChangedDto {
    pub devices: Vec<AudioOutputDevice>,
    pub routing: BusRouteResolution,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingLoadRequest {
    pub beat_map_json: String,
    pub original_path: Option<String>,
    pub no_drums_path: Option<String>,
    pub drums_path: Option<String>,
    pub playback_rate: Option<f64>,
    pub stem_mix: Option<BackingStemMix>,
    pub click_style: Option<BackingClickStyle>,
    pub start_track_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingLoadResult {
    pub duration_sec: f64,
    pub beat_count: usize,
    pub has_original: bool,
    pub has_no_drums: bool,
    pub has_drums: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingLoadProgressDto {
    pub phase: String,
    pub progress01: f64,
    pub eta_sec: Option<f64>,
    pub ready_to_play: bool,
    pub secondary_loading: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackingStartResult {
    pub start_engine_ms: f64,
    pub start_track_sec: f64,
    pub playback_rate: f64,
    pub sample_rate: f64,
    pub hardware_latency_ms: f64,
    pub backing_routing: BusRouteResolution,
    pub click_routing: BusRouteResolution,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClockIpcEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        start_engine_ms: f64,
        bpm: f64,
        time_signature: TimeSignature,
        sample_rate: f64,
        hardware_latency_ms: f64,
    },
    #[serde(rename_all = "camelCase")]
    Stopped,
    #[serde(rename_all = "camelCase")]
    SegmentAdded { segment: TempoSegment, bpm: f64 },
    #[serde(rename_all = "camelCase")]
    Beat {
        beat_index: u64,
        bar_index: u64,
        beat_in_bar: u8,
        subdivision_index: u8,
        subdivision: u8,
        accent: BeatAccent,
        bpm: f64,
        audible_engine_ms: f64,
    },
    #[serde(rename_all = "camelCase")]
    BackingStarted {
        start_engine_ms: f64,
        start_track_sec: f64,
        playback_rate: f64,
        sample_rate: f64,
        hardware_latency_ms: f64,
    },
    #[serde(rename_all = "camelCase")]
    BackingPosition {
        track_time_sec: f64,
        beat_position: f64,
        bpm: f64,
        engine_ms: f64,
    },
    #[serde(rename_all = "camelCase")]
    RoutingChanged { routing: BusRouteResolution },
    #[serde(rename_all = "camelCase")]
    TestToneState { playing: bool },
}

enum RtCommand {
    Start {
        start_engine_ms: f64,
        bpm: f64,
        time_signature: TimeSignature,
        subdivision: u8,
        accent_downbeat: bool,
        volume: f64,
        muted: bool,
        manual_offset_ms: f64,
        assignment: ChannelAssignment,
    },
    Stop,
    SetBpm(f64),
    SetTimeSignature(TimeSignature),
    SetSubdivision(u8),
    SetAccentDownbeat(bool),
    SetVolume(f64),
    SetMuted(bool),
    SetManualOffsetMs(f64),
    SetAssignment(ChannelAssignment),
    SetBackingAssignment(ChannelAssignment),
    BackingLoad {
        timeline: Box<BeatMapTimeline>,
        stems: BackingStems,
        mix: BackingStemMix,
        click_style: BackingClickStyle,
        start_track_sec: f64,
    },
    BackingUpdateStems(BackingStems),
    BackingUpdateTimeline(Box<BeatMapTimeline>),
    BackingUnload,
    BackingStart {
        start_engine_ms: f64,
        start_track_sec: f64,
        backing_assignment: ChannelAssignment,
        click_assignment: ChannelAssignment,
    },
    BackingStop,
    BackingSeek(f64),
    BackingSetLoop(Option<BackingLoopRange>),
    BackingSetRate(f64),
    BackingSetStemMix(BackingStemMix),
    BackingSetClickStyle(BackingClickStyle),
    TriggerTestTone(Option<ChannelAssignment>),
}

enum RtEvent {
    Started {
        start_engine_ms: f64,
        bpm: f64,
        time_signature: TimeSignature,
        sample_rate: f64,
        hardware_latency_ms: f64,
    },
    Stopped,
    SegmentAdded {
        segment: TempoSegment,
        bpm: f64,
    },
    Beat {
        beat_index: u64,
        bar_index: u64,
        beat_in_bar: u8,
        subdivision_index: u8,
        subdivision: u8,
        accent: BeatAccent,
        bpm: f64,
        audible_engine_ms: f64,
    },
    BackingStarted {
        start_engine_ms: f64,
        start_track_sec: f64,
        playback_rate: f64,
        sample_rate: f64,
        hardware_latency_ms: f64,
    },
    BackingPosition {
        track_time_sec: f64,
        beat_position: f64,
        bpm: f64,
        engine_ms: f64,
    },
    BackingResourcesDropped {
        _stems: BackingStems,
        _timeline: Option<Box<BeatMapTimeline>>,
    },
    TestToneFinished,
}

struct RtSharedQueues {
    cmd_tx: SpscQueue<RtCommand, 128>,
    evt_rx: SpscQueue<RtEvent, 256>,
}

struct RtRenderState {
    timebase: MachTimebase,
    timeline: BeatTimeline,
    synth: ClickSynthState,
    running: bool,
    pending_start: bool,
    planned_start_engine_ms: f64,
    bpm: f64,
    time_signature: TimeSignature,
    subdivision: u8,
    accent_downbeat: bool,
    volume: f64,
    muted: bool,
    manual_offset_ms: f64,
    assignment: ChannelAssignment,
    next_beat_index: u64,
    next_sub_index: u8,
    next_note_engine_ms: f64,
    mono_scratch: Vec<f32>,
    backing_left: Vec<f32>,
    backing_right: Vec<f32>,
    backing_assignment: ChannelAssignment,
    backing_timeline: Option<Box<BeatMapTimeline>>,
    backing_stems: BackingStems,
    backing_mix: BackingStemMix,
    backing_click_style: BackingClickStyle,
    backing_loop: Option<BackingLoopRange>,
    backing_running: bool,
    backing_pending_start: bool,
    backing_planned_start_engine_ms: f64,
    backing_track_time_sec: f64,
    backing_next_beat_idx: i64,
    backing_last_pos_emit_ms: f64,
    backing_stretcher: BackingTimeStretcher,
    was_test_tone_active: bool,
    test_tone_assignment_override: Option<ChannelAssignment>,
}

impl RtRenderState {
    fn new(timebase: MachTimebase, assignment: ChannelAssignment, sample_rate: f64) -> Self {
        Self {
            timebase,
            timeline: BeatTimeline::new(),
            synth: ClickSynthState::new(),
            running: false,
            pending_start: false,
            planned_start_engine_ms: 0.0,
            bpm: DEFAULT_BPM,
            time_signature: TimeSignature::default(),
            subdivision: 1,
            accent_downbeat: false,
            volume: 0.8,
            muted: false,
            manual_offset_ms: 0.0,
            assignment,
            next_beat_index: 0,
            next_sub_index: 0,
            next_note_engine_ms: 0.0,
            mono_scratch: vec![0.0_f32; MAX_MONO_BLOCK_FRAMES],
            backing_left: vec![0.0_f32; MAX_MONO_BLOCK_FRAMES],
            backing_right: vec![0.0_f32; MAX_MONO_BLOCK_FRAMES],
            backing_assignment: ChannelAssignment::Stereo { left: 0, right: 1 },
            backing_timeline: None,
            backing_stems: BackingStems::default(),
            backing_mix: BackingStemMix::default(),
            backing_click_style: BackingClickStyle::default(),
            backing_loop: None,
            backing_running: false,
            backing_pending_start: false,
            backing_planned_start_engine_ms: 0.0,
            backing_track_time_sec: 0.0,
            backing_next_beat_idx: 0,
            backing_last_pos_emit_ms: 0.0,
            backing_stretcher: BackingTimeStretcher::new(sample_rate),
            was_test_tone_active: false,
            test_tone_assignment_override: None,
        }
    }

    fn process_block(
        &mut self,
        queues: &RtSharedQueues,
        buffers: &mut [DrumsAudioBufferDesc],
        sample_rate: f64,
        output_host_time: u64,
        hardware_latency_ms: f64,
    ) {
        let buf_start_engine_ms = self.timebase.host_time_to_engine_ms(output_host_time);
        let frames = buffers.first().map(|b| b.num_frames as usize).unwrap_or(0);
        if frames == 0 || sample_rate <= 0.0 {
            return;
        }
        let buf_duration_ms = (frames as f64 / sample_rate) * 1000.0;
        let buf_end_engine_ms = buf_start_engine_ms + buf_duration_ms;

        // Drain control commands
        while let Some(cmd) = queues.cmd_tx.pop() {
            match cmd {
                RtCommand::Start {
                    start_engine_ms,
                    bpm,
                    time_signature,
                    subdivision,
                    accent_downbeat,
                    volume,
                    muted,
                    manual_offset_ms,
                    assignment,
                } => {
                    self.planned_start_engine_ms = start_engine_ms;
                    self.bpm = clamp_bpm(bpm);
                    self.time_signature = time_signature.sanitized();
                    self.subdivision = clamp_subdivision(subdivision);
                    self.accent_downbeat = accent_downbeat;
                    self.volume = clamp_volume(volume);
                    self.muted = muted;
                    self.manual_offset_ms = clamp_manual_offset_ms(manual_offset_ms);
                    self.assignment = assignment;
                    self.pending_start = true;
                    self.running = false;
                }
                RtCommand::Stop => {
                    self.pending_start = false;
                    if self.running {
                        self.running = false;
                        self.timeline.stop();
                        let _ = queues.evt_rx.push(RtEvent::Stopped);
                    }
                }
                RtCommand::SetBpm(new_bpm) => {
                    let clamped = clamp_bpm(new_bpm);
                    self.bpm = clamped;
                    if self.running {
                        if let Some(seg) = self.timeline.set_bpm(self.next_note_engine_ms, clamped)
                        {
                            let _ = queues.evt_rx.push(RtEvent::SegmentAdded {
                                segment: seg,
                                bpm: clamped,
                            });
                        }
                    }
                }
                RtCommand::SetTimeSignature(ts) => {
                    self.time_signature = ts.sanitized();
                    self.timeline.set_time_signature(self.time_signature);
                }
                RtCommand::SetSubdivision(sub) => {
                    self.subdivision = clamp_subdivision(sub);
                    if self.next_sub_index >= self.subdivision {
                        self.next_sub_index = 0;
                    }
                }
                RtCommand::SetAccentDownbeat(enabled) => {
                    self.accent_downbeat = enabled;
                }
                RtCommand::SetVolume(vol) => {
                    self.volume = clamp_volume(vol);
                }
                RtCommand::SetMuted(muted) => {
                    self.muted = muted;
                }
                RtCommand::SetManualOffsetMs(off) => {
                    self.manual_offset_ms = clamp_manual_offset_ms(off);
                }
                RtCommand::SetAssignment(assignment) => {
                    self.assignment = assignment;
                }
                RtCommand::SetBackingAssignment(assignment) => {
                    self.backing_assignment = assignment;
                }
                RtCommand::BackingLoad {
                    timeline,
                    stems,
                    mix,
                    click_style,
                    start_track_sec,
                } => {
                    let old_stems = std::mem::replace(&mut self.backing_stems, stems);
                    let old_tl = self.backing_timeline.replace(timeline);
                    let _ = queues.evt_rx.push(RtEvent::BackingResourcesDropped {
                        _stems: old_stems,
                        _timeline: old_tl,
                    });
                    self.backing_mix = mix.clamped();
                    self.backing_click_style = click_style;
                    self.backing_track_time_sec = start_track_sec;
                    self.backing_running = false;
                    self.backing_pending_start = false;
                    self.backing_stretcher.reset();
                }
                RtCommand::BackingUpdateStems(stems) => {
                    let old_stems = std::mem::replace(&mut self.backing_stems, stems);
                    let _ = queues.evt_rx.push(RtEvent::BackingResourcesDropped {
                        _stems: old_stems,
                        _timeline: None,
                    });
                }
                RtCommand::BackingUpdateTimeline(tl) => {
                    let next_beat = tl.beat_at_time_sec(self.backing_track_time_sec).ceil() as i64;
                    let old_tl = self.backing_timeline.replace(tl);
                    self.backing_next_beat_idx = next_beat;
                    let _ = queues.evt_rx.push(RtEvent::BackingResourcesDropped {
                        _stems: BackingStems::default(),
                        _timeline: old_tl,
                    });
                }
                RtCommand::BackingUnload => {
                    self.backing_running = false;
                    self.backing_pending_start = false;
                    self.backing_stretcher.reset();
                    let old_stems = std::mem::take(&mut self.backing_stems);
                    let old_tl = self.backing_timeline.take();
                    let _ = queues.evt_rx.push(RtEvent::BackingResourcesDropped {
                        _stems: old_stems,
                        _timeline: old_tl,
                    });
                }
                RtCommand::BackingStart {
                    start_engine_ms,
                    start_track_sec,
                    backing_assignment,
                    click_assignment,
                } => {
                    self.running = false;
                    self.pending_start = false;
                    self.backing_assignment = backing_assignment;
                    self.assignment = click_assignment;
                    self.backing_planned_start_engine_ms = start_engine_ms;
                    self.backing_track_time_sec = start_track_sec;
                    self.backing_pending_start = true;
                    self.backing_running = false;
                    self.backing_stretcher.reset();
                }
                RtCommand::BackingStop => {
                    self.backing_pending_start = false;
                    if self.backing_running {
                        self.backing_running = false;
                        let _ = queues.evt_rx.push(RtEvent::Stopped);
                    }
                }
                RtCommand::BackingSeek(track_time_sec) => {
                    self.backing_track_time_sec = track_time_sec;
                    self.backing_stretcher.reset();
                    if let Some(tl) = &self.backing_timeline {
                        self.backing_next_beat_idx =
                            (tl.beat_at_time_sec(track_time_sec) - 1e-6).ceil() as i64;
                    }
                }
                RtCommand::BackingSetLoop(loop_range) => {
                    self.backing_loop = loop_range;
                }
                RtCommand::BackingSetRate(rate) => {
                    if let Some(tl) = &mut self.backing_timeline {
                        tl.set_playback_rate(rate);
                    }
                }
                RtCommand::BackingSetStemMix(mix) => {
                    self.backing_mix = mix.clamped();
                }
                RtCommand::BackingSetClickStyle(style) => {
                    self.backing_click_style = style;
                }
                RtCommand::TriggerTestTone(assignment_override) => {
                    self.test_tone_assignment_override = assignment_override;
                    self.synth.trigger_test_tone(sample_rate);
                    self.was_test_tone_active = true;
                }
            }
        }

        if self.pending_start {
            self.pending_start = false;
            let start_engine_ms = if self.planned_start_engine_ms >= buf_start_engine_ms {
                self.planned_start_engine_ms
            } else {
                buf_start_engine_ms + REBASE_LEAD_MS
            };
            self.timeline
                .start(start_engine_ms, self.bpm, self.time_signature);
            self.running = true;
            self.next_beat_index = 0;
            self.next_sub_index = 0;
            self.next_note_engine_ms = start_engine_ms;
            let _ = queues.evt_rx.push(RtEvent::Started {
                start_engine_ms,
                bpm: self.bpm,
                time_signature: self.time_signature,
                sample_rate,
                hardware_latency_ms,
            });
        }

        if self.running {
            let numerator = self.time_signature.numerator.max(1) as u64;
            let mut guard = 0;
            while self.next_note_engine_ms < buf_end_engine_ms && guard < 16 {
                guard += 1;
                let offset_ms = (self.next_note_engine_ms - buf_start_engine_ms).max(0.0);
                let delay_frames = ((offset_ms / 1000.0) * sample_rate).round() as usize;
                let delay_frames = delay_frames.min(frames.saturating_sub(1));

                let beat_index = self.next_beat_index;
                let sub_index = self.next_sub_index;
                let bar_index = beat_index / numerator;
                let beat_in_bar = ((beat_index % numerator) + 1) as u8;
                let accent = classify_beat_accent(beat_in_bar, sub_index, self.time_signature);

                self.synth.trigger_click(
                    accent,
                    self.accent_downbeat,
                    self.volume,
                    self.muted,
                    sample_rate,
                    delay_frames,
                );

                let _ = queues.evt_rx.push(RtEvent::Beat {
                    beat_index,
                    bar_index,
                    beat_in_bar,
                    subdivision_index: sub_index,
                    subdivision: self.subdivision,
                    accent,
                    bpm: self.bpm,
                    audible_engine_ms: self.next_note_engine_ms + self.manual_offset_ms,
                });

                let sub_duration_ms = 60_000.0 / self.bpm / (self.subdivision as f64);
                self.next_note_engine_ms += sub_duration_ms;
                self.next_sub_index += 1;
                if self.next_sub_index >= self.subdivision {
                    self.next_sub_index = 0;
                    self.next_beat_index += 1;
                }
            }
        }

        if self.backing_pending_start {
            self.backing_pending_start = false;
            if let Some(tl) = &self.backing_timeline {
                let start_engine_ms = if self.backing_planned_start_engine_ms >= buf_start_engine_ms {
                    self.backing_planned_start_engine_ms
                } else {
                    buf_start_engine_ms + REBASE_LEAD_MS
                };
                self.backing_next_beat_idx =
                    (tl.beat_at_time_sec(self.backing_track_time_sec) - 1e-6).ceil() as i64;
                self.backing_last_pos_emit_ms = buf_start_engine_ms - 100.0;
                self.backing_running = true;
                let _ = queues.evt_rx.push(RtEvent::BackingStarted {
                    start_engine_ms,
                    start_track_sec: self.backing_track_time_sec,
                    playback_rate: tl.playback_rate(),
                    sample_rate,
                    hardware_latency_ms,
                });
            }
        }

        let render_len = frames.min(self.mono_scratch.len());
        if self.backing_running {
            let block_start_track_sec = self.backing_track_time_sec;
            let rate = self
                .backing_timeline
                .as_ref()
                .map(|tl| tl.playback_rate())
                .unwrap_or(1.0);
            let block_end_track_sec =
                block_start_track_sec + (render_len as f64 / sample_rate) * rate;

            if let Some(tl) = &self.backing_timeline {
                let mut guard = 0;
                while guard < 16 {
                    let b_idx = self.backing_next_beat_idx;
                    let b_track_sec = tl.time_sec_for_beat(b_idx as f64);
                    if b_track_sec >= block_end_track_sec {
                        break;
                    }
                    guard += 1;
                    if b_track_sec >= block_start_track_sec - 0.005 {
                        let rel_sec = (b_track_sec - block_start_track_sec).max(0.0) / rate;
                        let delay_frames = ((rel_sec * sample_rate).round() as usize)
                            .min(render_len.saturating_sub(1));
                        let accent = tl.accent_for_beat_index(b_idx, 0);
                        let in_silence = b_track_sec >= 0.0
                            && self.backing_click_style.mute_in_flagged_silence
                            && tl.is_in_flagged_silence(b_track_sec);
                        let eff_vol =
                            (self.backing_click_style.volume * self.backing_mix.click as f64)
                                .clamp(0.0, 1.0);
                        if !in_silence {
                            self.synth.trigger_click(
                                accent,
                                self.backing_click_style.accent_downbeat,
                                eff_vol,
                                self.backing_click_style.muted,
                                sample_rate,
                                delay_frames,
                            );
                        }
                        let bar_idx = tl.bar_index_for_beat(b_idx as f64).max(0) as u64;
                        let bib = tl.beat_in_bar(b_idx as f64).max(1) as u8;
                        let _ = queues.evt_rx.push(RtEvent::Beat {
                            beat_index: b_idx.max(0) as u64,
                            bar_index: bar_idx,
                            beat_in_bar: bib,
                            subdivision_index: 0,
                            subdivision: 1,
                            accent,
                            bpm: tl.bpm_at_beat(b_idx as f64),
                            audible_engine_ms: buf_start_engine_ms
                                + rel_sec * 1000.0
                                + self.manual_offset_ms,
                        });
                    }
                    self.backing_next_beat_idx += 1;
                }
            }

            let prev_t = self.backing_track_time_sec;
            self.backing_stretcher.render(
                &self.backing_stems,
                &self.backing_mix,
                self.backing_loop,
                &mut self.backing_track_time_sec,
                rate,
                sample_rate,
                &mut self.backing_left[..render_len],
                &mut self.backing_right[..render_len],
            );

            // Reset beat cursor if loop wrapped backwards.
            if self.backing_track_time_sec < prev_t {
                if let Some(tl) = &self.backing_timeline {
                    self.backing_next_beat_idx =
                        tl.beat_at_time_sec(self.backing_track_time_sec).ceil() as i64;
                }
            }

            if buf_start_engine_ms - self.backing_last_pos_emit_ms >= 30.0 {
                self.backing_last_pos_emit_ms = buf_start_engine_ms;
                if let Some(tl) = &self.backing_timeline {
                    let bp = tl.beat_at_time_sec(self.backing_track_time_sec);
                    let _ = queues.evt_rx.push(RtEvent::BackingPosition {
                        track_time_sec: self.backing_track_time_sec,
                        beat_position: bp,
                        bpm: tl.bpm_at_beat(bp),
                        engine_ms: buf_start_engine_ms,
                    });
                }
            }

            // Route backing stereo bus strictly onto its assigned physical channels (default Playback 1-2).
            mix_stereo_to_channels(
                &self.backing_left[..render_len],
                &self.backing_right[..render_len],
                self.backing_assignment,
                |target_ch, frame_idx, sample| {
                    let mut ch_cursor = 0usize;
                    for buf in buffers.iter_mut() {
                        let nc = buf.num_channels as usize;
                        if target_ch >= ch_cursor && target_ch < ch_cursor + nc {
                            let local_ch = target_ch - ch_cursor;
                            let idx = frame_idx * nc + local_ch;
                            let total = (buf.num_frames as usize) * nc;
                            if idx < total && !buf.data.is_null() {
                                unsafe {
                                    *buf.data.add(idx) += sample;
                                }
                            }
                            break;
                        }
                        ch_cursor += nc;
                    }
                },
            );
        }

        let mono_slice = &mut self.mono_scratch[..render_len];
        let test_tone_was_active = self.synth.is_test_tone_active();
        self.synth.render_mono(mono_slice, sample_rate);

        let target_assignment = if test_tone_was_active {
            self.test_tone_assignment_override.unwrap_or(self.assignment)
        } else {
            self.assignment
        };

        if self.was_test_tone_active && !self.synth.is_test_tone_active() {
            self.was_test_tone_active = false;
            self.test_tone_assignment_override = None;
            let _ = queues.evt_rx.push(RtEvent::TestToneFinished);
        }

        // Write rendered mono click/test-tone strictly onto assigned physical output channels.
        let mut active_chs = [0usize; 2];
        let active_count = target_assignment.active_channels(&mut active_chs);
        let active = &active_chs[..active_count];

        mix_mono_to_channels(mono_slice, active, |target_ch, frame_idx, sample| {
            let mut ch_cursor = 0usize;
            for buf in buffers.iter_mut() {
                let nc = buf.num_channels as usize;
                if target_ch >= ch_cursor && target_ch < ch_cursor + nc {
                    let local_ch = target_ch - ch_cursor;
                    let idx = frame_idx * nc + local_ch;
                    let total = (buf.num_frames as usize) * nc;
                    if idx < total && !buf.data.is_null() {
                        unsafe {
                            *buf.data.add(idx) += sample;
                        }
                    }
                    break;
                }
                ch_cursor += nc;
            }
        });
    }
}

struct ClockControlState {
    is_running: bool,
    bpm: f64,
    time_signature: TimeSignature,
    subdivision: u8,
    accent_downbeat: bool,
    volume: f64,
    muted: bool,
    manual_offset_ms: f64,
    sample_rate: Option<f64>,
    hardware_latency_ms: f64,
    timeline_start_engine_ms: Option<f64>,
    test_tone_playing: bool,
    transient_test_tone: bool,
}

impl Default for ClockControlState {
    fn default() -> Self {
        Self {
            is_running: false,
            bpm: DEFAULT_BPM,
            time_signature: TimeSignature::default(),
            subdivision: 1,
            accent_downbeat: false,
            volume: 0.8,
            muted: false,
            manual_offset_ms: 0.0,
            sample_rate: None,
            hardware_latency_ms: 0.0,
            timeline_start_engine_ms: None,
            test_tone_playing: false,
            transient_test_tone: false,
        }
    }
}

struct MidiState {
    handle: Option<NativeMidiHandle>,
    framers: HashMap<String, MidiStreamFramer>,
    enabled_input_ids: Option<HashSet<String>>,
    inputs: Vec<MidiPortDto>,
    outputs: Vec<MidiPortDto>,
    listener: Option<Arc<dyn Fn(MidiIpcEvent) + Send + Sync>>,
}

impl Default for MidiState {
    fn default() -> Self {
        Self {
            handle: None,
            framers: HashMap::new(),
            enabled_input_ids: None,
            inputs: Vec::new(),
            outputs: Vec::new(),
            listener: None,
        }
    }
}

struct AudioState {
    router: AudioBusRouter,
    devices: Vec<AudioOutputDevice>,
    stream: Option<NativeAudioStreamHandle>,
    queues: Option<Arc<RtSharedQueues>>,
    _device_listener: Option<NativeAudioDeviceListener>,
    devices_listener: Option<Arc<dyn Fn(AudioOutputsChangedDto) + Send + Sync>>,
    clock_listener: Option<Arc<dyn Fn(ClockIpcEvent) + Send + Sync>>,
    backing_staged: Option<(Box<BeatMapTimeline>, BackingStems, BackingStemMix, BackingClickStyle, f64)>,
    backing_loop: Option<BackingLoopRange>,
    backing_running: bool,
    control: ClockControlState,
}

impl AudioState {
    fn new() -> Self {
        Self {
            router: AudioBusRouter::new(),
            devices: list_audio_devices(),
            stream: None,
            queues: None,
            _device_listener: None,
            devices_listener: None,
            clock_listener: None,
            backing_staged: None,
            backing_loop: None,
            backing_running: false,
            control: ClockControlState::default(),
        }
    }
}

struct WakeLockManager {
    next_id: u64,
    assertions: HashMap<u64, u32>,
}

impl WakeLockManager {
    fn new() -> Self {
        Self {
            next_id: 1,
            assertions: HashMap::new(),
        }
    }

    fn acquire(&mut self) -> Result<u64, String> {
        let os_id = wake_lock_acquire().map_err(|rc| format!("IOPMAssertion failed ({rc})"))?;
        let token = self.next_id;
        self.next_id += 1;
        self.assertions.insert(token, os_id);
        Ok(token)
    }

    fn release(&mut self, token: u64) {
        if let Some(os_id) = self.assertions.remove(&token) {
            wake_lock_release(os_id);
        }
    }
}

impl Drop for WakeLockManager {
    fn drop(&mut self) {
        for (_, os_id) in self.assertions.drain() {
            wake_lock_release(os_id);
        }
    }
}

pub struct DrumsEngine {
    timebase: MachTimebase,
    midi: Arc<Mutex<MidiState>>,
    audio: Arc<Mutex<AudioState>>,
    wake_locks: Mutex<WakeLockManager>,
    backing_load_generation: Arc<AtomicU64>,
    dispatcher_stop: Arc<AtomicBool>,
    dispatcher_thread: Mutex<Option<JoinHandle<()>>>,
}

impl DrumsEngine {
    pub fn new() -> Arc<Self> {
        let (numer, denom) = mach_timebase_info();
        let timebase = MachTimebase::new(mach_absolute_time(), numer, denom);
        let midi = Arc::new(Mutex::new(MidiState::default()));
        let audio = Arc::new(Mutex::new(AudioState::new()));
        let dispatcher_stop = Arc::new(AtomicBool::new(false));

        let engine = Arc::new(Self {
            timebase,
            midi,
            audio,
            wake_locks: Mutex::new(WakeLockManager::new()),
            backing_load_generation: Arc::new(AtomicU64::new(0)),
            dispatcher_stop,
            dispatcher_thread: Mutex::new(None),
        });

        // Register CoreAudio device hotplug listener
        let audio_weak = Arc::downgrade(&engine.audio);
        let tb = engine.timebase;
        let listener = NativeAudioDeviceListener::register(Box::new(move || {
            if let Some(audio_arc) = audio_weak.upgrade() {
                handle_audio_devices_changed(&audio_arc, tb);
            }
        }));
        if let Ok(mut a) = engine.audio.lock() {
            a._device_listener = listener;
        }

        // Start 4 ms dispatcher thread forwarding RT SPSC events to IPC listeners
        let stop_flag = Arc::clone(&engine.dispatcher_stop);
        let audio_arc = Arc::clone(&engine.audio);
        let handle = thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                let mut events_to_emit = Vec::new();
                let mut stop_transient_stream = false;
                let mut clock_cb = None;

                if let Ok(mut a) = audio_arc.lock() {
                    if let Some(queues) = a.queues.clone() {
                        while let Some(ev) = queues.evt_rx.pop() {
                            match ev {
                                RtEvent::Started {
                                    start_engine_ms,
                                    bpm,
                                    time_signature,
                                    sample_rate,
                                    hardware_latency_ms,
                                } => {
                                    a.control.timeline_start_engine_ms = Some(start_engine_ms);
                                    a.control.sample_rate = Some(sample_rate);
                                    a.control.hardware_latency_ms = hardware_latency_ms;
                                    events_to_emit.push(ClockIpcEvent::Started {
                                        start_engine_ms,
                                        bpm,
                                        time_signature,
                                        sample_rate,
                                        hardware_latency_ms,
                                    });
                                }
                                RtEvent::Stopped => {
                                    a.control.is_running = false;
                                    events_to_emit.push(ClockIpcEvent::Stopped);
                                }
                                RtEvent::SegmentAdded { segment, bpm } => {
                                    events_to_emit.push(ClockIpcEvent::SegmentAdded { segment, bpm });
                                }
                                RtEvent::Beat {
                                    beat_index,
                                    bar_index,
                                    beat_in_bar,
                                    subdivision_index,
                                    subdivision,
                                    accent,
                                    bpm,
                                    audible_engine_ms,
                                } => {
                                    events_to_emit.push(ClockIpcEvent::Beat {
                                        beat_index,
                                        bar_index,
                                        beat_in_bar,
                                        subdivision_index,
                                        subdivision,
                                        accent,
                                        bpm,
                                        audible_engine_ms,
                                    });
                                }
                                RtEvent::TestToneFinished => {
                                    a.control.test_tone_playing = false;
                                    if a.control.transient_test_tone && !a.control.is_running {
                                        a.control.transient_test_tone = false;
                                        stop_transient_stream = true;
                                    }
                                    events_to_emit
                                        .push(ClockIpcEvent::TestToneState { playing: false });
                                }
                                RtEvent::BackingStarted {
                                    start_engine_ms,
                                    start_track_sec,
                                    playback_rate,
                                    sample_rate,
                                    hardware_latency_ms,
                                } => {
                                    a.control.sample_rate = Some(sample_rate);
                                    a.control.hardware_latency_ms = hardware_latency_ms;
                                    events_to_emit.push(ClockIpcEvent::BackingStarted {
                                        start_engine_ms,
                                        start_track_sec,
                                        playback_rate,
                                        sample_rate,
                                        hardware_latency_ms,
                                    });
                                }
                                RtEvent::BackingPosition {
                                    track_time_sec,
                                    beat_position,
                                    bpm,
                                    engine_ms,
                                } => {
                                    events_to_emit.push(ClockIpcEvent::BackingPosition {
                                        track_time_sec,
                                        beat_position,
                                        bpm,
                                        engine_ms,
                                    });
                                }
                                RtEvent::BackingResourcesDropped { _stems, _timeline } => {
                                    // Deallocated safely on this non-RT dispatcher thread.
                                    drop(_stems);
                                    drop(_timeline);
                                }
                            }
                        }
                    }
                    if stop_transient_stream {
                        a.stream = None;
                        a.queues = None;
                    }
                    if !events_to_emit.is_empty() {
                        clock_cb = a.clock_listener.clone();
                    }
                }

                if let Some(cb) = clock_cb {
                    for ev in events_to_emit {
                        cb(ev);
                    }
                }

                thread::sleep(Duration::from_millis(4));
            }
        });
        if let Ok(mut slot) = engine.dispatcher_thread.lock() {
            *slot = Some(handle);
        }

        engine
    }

    pub fn now_engine_ms(&self) -> f64 {
        self.timebase.now_engine_ms()
    }

    pub fn midi_connect(
        &self,
        listener: Arc<dyn Fn(MidiIpcEvent) + Send + Sync>,
    ) -> Result<(Vec<MidiPortDto>, Vec<MidiPortDto>), String> {
        let midi_arc = Arc::clone(&self.midi);
        let timebase = self.timebase;

        let mut state = midi_arc.lock().map_err(|_| "MIDI lock poisoned".to_string())?;
        state.listener = Some(Arc::clone(&listener));

        if state.handle.is_some() {
            return Ok((state.inputs.clone(), state.outputs.clone()));
        }

        let midi_pkt_arc = Arc::clone(&midi_arc);
        let midi_ports_arc = Arc::clone(&midi_arc);

        let cbs = MidiCallbacks {
            on_packet: Box::new(move |port_id, port_name, host_time, raw_bytes| {
                let ts_ms = timebase.host_time_to_engine_ms(host_time);
                let mut cb = None;
                let mut framed = Vec::new();
                if let Ok(mut ms) = midi_pkt_arc.lock() {
                    if let Some(filter) = &ms.enabled_input_ids {
                        if !filter.contains(port_id) {
                            return;
                        }
                    }
                    let framer = ms.framers.entry(port_id.to_string()).or_default();
                    framed = framer.push_packet(raw_bytes, ts_ms);
                    if !framed.is_empty() {
                        cb = ms.listener.clone();
                    }
                }
                if let Some(emit) = cb {
                    for msg in framed {
                        emit(MidiIpcEvent::Frame {
                            port_id: port_id.to_string(),
                            port_name: port_name.to_string(),
                            timestamp_ms: msg.timestamp_ms,
                            data: msg.bytes,
                        });
                    }
                }
            }),
            on_ports_changed: Box::new(move |inputs, outputs| {
                let in_dtos: Vec<MidiPortDto> = inputs.into_iter().map(Into::into).collect();
                let out_dtos: Vec<MidiPortDto> = outputs.into_iter().map(Into::into).collect();
                let mut cb = None;
                if let Ok(mut ms) = midi_ports_arc.lock() {
                    ms.inputs = in_dtos.clone();
                    ms.outputs = out_dtos.clone();
                    cb = ms.listener.clone();
                }
                if let Some(emit) = cb {
                    emit(MidiIpcEvent::Ports {
                        inputs: in_dtos,
                        outputs: out_dtos,
                    });
                }
            }),
        };

        drop(state);
        let handle = NativeMidiHandle::start(cbs)
            .ok_or_else(|| "Failed to initialize native CoreMIDI client.".to_string())?;
        let mut state = midi_arc.lock().map_err(|_| "MIDI lock poisoned".to_string())?;
        state.handle = Some(handle);
        Ok((state.inputs.clone(), state.outputs.clone()))
    }

    pub fn midi_disconnect(&self) {
        let handle = if let Ok(mut state) = self.midi.lock() {
            state.listener = None;
            state.framers.clear();
            state.handle.take()
        } else {
            None
        };
        drop(handle);
    }

    pub fn midi_set_enabled_inputs(&self, ids: Option<Vec<String>>) {
        if let Ok(mut state) = self.midi.lock() {
            state.enabled_input_ids = ids.map(|v| v.into_iter().collect());
        }
    }

    pub fn midi_send(
        &self,
        output_id: &str,
        bytes: &[u8],
        timestamp_engine_ms: Option<f64>,
    ) -> Result<(), String> {
        let host_time = timestamp_engine_ms
            .map(|ms| self.timebase.engine_ms_to_host_time(ms))
            .unwrap_or(0);
        let state = self.midi.lock().map_err(|_| "MIDI lock poisoned".to_string())?;
        let handle = state
            .handle
            .as_ref()
            .ok_or_else(|| "CoreMIDI is not connected.".to_string())?;
        handle
            .send(output_id, bytes, host_time)
            .map_err(|rc| format!("CoreMIDI send failed (status {rc})"))
    }

    pub fn set_audio_devices_listener(
        &self,
        listener: Arc<dyn Fn(AudioOutputsChangedDto) + Send + Sync>,
    ) {
        if let Ok(mut a) = self.audio.lock() {
            a.devices_listener = Some(listener);
        }
    }

    pub fn set_clock_listener(&self, listener: Arc<dyn Fn(ClockIpcEvent) + Send + Sync>) {
        if let Ok(mut a) = self.audio.lock() {
            a.clock_listener = Some(listener);
        }
    }

    pub fn audio_list_outputs(&self) -> Vec<AudioOutputDevice> {
        let devices = list_audio_devices();
        if let Ok(mut a) = self.audio.lock() {
            a.devices = devices.clone();
        }
        devices
    }

    pub fn audio_get_routing(&self) -> BusRouteResolution {
        let devices = list_audio_devices();
        if let Ok(mut a) = self.audio.lock() {
            a.devices = devices;
            return a.router.resolve(AudioBusId::Click, &a.devices);
        }
        AudioBusRouter::new().resolve(AudioBusId::Click, &[])
    }

    pub fn audio_get_backing_routing(&self) -> BusRouteResolution {
        let devices = list_audio_devices();
        if let Ok(mut a) = self.audio.lock() {
            a.devices = devices;
            return a.router.resolve(AudioBusId::BackingTrack, &a.devices);
        }
        AudioBusRouter::new().resolve(AudioBusId::BackingTrack, &[])
    }

    pub fn audio_set_output_device(&self, device_id: String) -> Result<BusRouteResolution, String> {
        let devices = list_audio_devices();
        let (routing, was_running, emit_cb) = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.devices = devices;
            a.router.set_output_device(device_id);
            let routing = a.router.resolve(AudioBusId::Click, &a.devices);
            let was_running = a.control.is_running;
            let emit_cb = a.clock_listener.clone();
            (routing, was_running, emit_cb)
        };

        if was_running {
            self.reopen_stream_for_running_clock(&routing)?;
        }

        if let Some(cb) = emit_cb {
            cb(ClockIpcEvent::RoutingChanged {
                routing: routing.clone(),
            });
        }
        Ok(routing)
    }

    pub fn audio_set_click_assignment(
        &self,
        device_id: String,
        assignment: ChannelAssignment,
    ) -> Result<BusRouteResolution, String> {
        let devices = list_audio_devices();
        let (routing, emit_cb) = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.devices = devices;
            a.router
                .set_bus_assignment(AudioBusId::Click, device_id, assignment);
            let routing = a.router.resolve(AudioBusId::Click, &a.devices);
            if let Some(queues) = &a.queues {
                let _ = queues
                    .cmd_tx
                    .push(RtCommand::SetAssignment(routing.resolved_assignment));
            }
            (routing, a.clock_listener.clone())
        };

        if let Some(cb) = emit_cb {
            cb(ClockIpcEvent::RoutingChanged {
                routing: routing.clone(),
            });
        }
        Ok(routing)
    }

    pub fn audio_play_test_tone(&self) -> Result<(), String> {
        self.audio_play_test_tone_for_bus(AudioBusId::Click)
    }

    pub fn audio_play_test_tone_for_bus(&self, bus: AudioBusId) -> Result<(), String> {
        let devices = list_audio_devices();
        let (need_stream, routing, emit_cb) = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.devices = devices;
            let routing = a.router.resolve(bus, &a.devices);
            if let Some(queues) = &a.queues {
                if bus == AudioBusId::Click {
                    let _ = queues
                        .cmd_tx
                        .push(RtCommand::SetAssignment(routing.resolved_assignment));
                }
                let _ = queues
                    .cmd_tx
                    .push(RtCommand::TriggerTestTone(Some(routing.resolved_assignment)));
                a.control.test_tone_playing = true;
                (false, routing, a.clock_listener.clone())
            } else {
                (true, routing, a.clock_listener.clone())
            }
        };

        if need_stream {
            let dev_sr = self
                .audio
                .lock()
                .ok()
                .and_then(|a| {
                    a.devices
                        .iter()
                        .find(|d| d.device_id == routing.resolved_device_id)
                        .map(|d| d.sample_rate)
                })
                .unwrap_or(48_000.0);
            let (stream, queues) = open_audio_stream(
                &routing.resolved_device_id,
                self.timebase,
                routing.resolved_assignment,
                dev_sr,
            )?;
            let _ = queues
                .cmd_tx
                .push(RtCommand::TriggerTestTone(Some(routing.resolved_assignment)));
            if let Ok(mut a) = self.audio.lock() {
                a.control.sample_rate = Some(stream.sample_rate);
                a.control.hardware_latency_ms = stream.hardware_latency_ms;
                a.control.test_tone_playing = true;
                a.control.transient_test_tone = true;
                a.stream = Some(stream);
                a.queues = Some(queues);
            }
        }

        if let Some(cb) = emit_cb {
            cb(ClockIpcEvent::TestToneState { playing: true });
        }
        Ok(())
    }

    pub fn clock_start(&self) -> Result<ClockStartResult, String> {
        let devices = list_audio_devices();
        let (routing, cfg) = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.devices = devices;
            let routing = a.router.resolve(AudioBusId::Click, &a.devices);
            let cfg = (
                a.control.bpm,
                a.control.time_signature,
                a.control.subdivision,
                a.control.accent_downbeat,
                a.control.volume,
                a.control.muted,
                a.control.manual_offset_ms,
            );
            (routing, cfg)
        };

        if routing.resolved_device_id.is_empty() {
            return Err("No CoreAudio output device available.".to_string());
        }

        let dev_sr = self
            .audio
            .lock()
            .ok()
            .and_then(|a| {
                a.devices
                    .iter()
                    .find(|d| d.device_id == routing.resolved_device_id)
                    .map(|d| d.sample_rate)
            })
            .unwrap_or(48_000.0);
        let (stream, queues) = open_audio_stream(
            &routing.resolved_device_id,
            self.timebase,
            routing.resolved_assignment,
            dev_sr,
        )?;
        let sample_rate = stream.sample_rate;
        let hardware_latency_ms = stream.hardware_latency_ms;
        let start_engine_ms = self.timebase.now_engine_ms() + START_LEAD_MS;

        let _ = queues.cmd_tx.push(RtCommand::Start {
            start_engine_ms,
            bpm: cfg.0,
            time_signature: cfg.1,
            subdivision: cfg.2,
            accent_downbeat: cfg.3,
            volume: cfg.4,
            muted: cfg.5,
            manual_offset_ms: cfg.6,
            assignment: routing.resolved_assignment,
        });

        let old_stream = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.control.is_running = true;
            a.control.transient_test_tone = false;
            a.control.sample_rate = Some(sample_rate);
            a.control.hardware_latency_ms = hardware_latency_ms;
            a.control.timeline_start_engine_ms = Some(start_engine_ms);
            a.queues = Some(queues);
            a.stream.replace(stream)
        };
        drop(old_stream);

        Ok(ClockStartResult {
            start_engine_ms,
            sample_rate,
            hardware_latency_ms,
            routing,
        })
    }

    pub fn clock_stop(&self) {
        let (old_stream, emit_cb) = if let Ok(mut a) = self.audio.lock() {
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::Stop);
            }
            a.control.is_running = false;
            a.control.test_tone_playing = false;
            a.control.transient_test_tone = false;
            a.queues = None;
            (a.stream.take(), a.clock_listener.clone())
        } else {
            (None, None)
        };
        drop(old_stream);
        if let Some(cb) = emit_cb {
            cb(ClockIpcEvent::Stopped);
        }
    }

    pub fn clock_set_bpm(&self, bpm: f64) {
        let clamped = clamp_bpm(bpm);
        if let Ok(mut a) = self.audio.lock() {
            a.control.bpm = clamped;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetBpm(clamped));
            }
        }
    }

    pub fn clock_set_time_signature(&self, ts: TimeSignature) {
        let sanitized = ts.sanitized();
        if let Ok(mut a) = self.audio.lock() {
            a.control.time_signature = sanitized;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetTimeSignature(sanitized));
            }
        }
    }

    pub fn clock_set_subdivision(&self, subdivision: u8) {
        let clamped = clamp_subdivision(subdivision);
        if let Ok(mut a) = self.audio.lock() {
            a.control.subdivision = clamped;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetSubdivision(clamped));
            }
        }
    }

    pub fn clock_set_accent_downbeat(&self, enabled: bool) {
        if let Ok(mut a) = self.audio.lock() {
            a.control.accent_downbeat = enabled;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetAccentDownbeat(enabled));
            }
        }
    }

    pub fn clock_set_volume(&self, volume: f64) {
        let clamped = clamp_volume(volume);
        if let Ok(mut a) = self.audio.lock() {
            a.control.volume = clamped;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetVolume(clamped));
            }
        }
    }

    pub fn clock_set_muted(&self, muted: bool) {
        if let Ok(mut a) = self.audio.lock() {
            a.control.muted = muted;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetMuted(muted));
            }
        }
    }

    pub fn clock_set_manual_offset_ms(&self, offset_ms: f64) {
        let clamped = clamp_manual_offset_ms(offset_ms);
        if let Ok(mut a) = self.audio.lock() {
            a.control.manual_offset_ms = clamped;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::SetManualOffsetMs(clamped));
            }
        }
    }

    pub fn clock_get_diagnostics(&self) -> ClockDiagnosticsDto {
        let engine_now_ms = self.now_engine_ms();
        if let Ok(a) = self.audio.lock() {
            ClockDiagnosticsDto {
                context_state: if a.control.is_running {
                    "running".to_string()
                } else {
                    "stopped".to_string()
                },
                sample_rate: a.control.sample_rate,
                hardware_latency_ms: a.control.hardware_latency_ms,
                manual_offset_ms: a.control.manual_offset_ms,
                sink_id: a.router.requested_device_id().to_string(),
                engine_now_ms,
                timeline_start_engine_ms: a.control.timeline_start_engine_ms,
            }
        } else {
            ClockDiagnosticsDto {
                context_state: "error".to_string(),
                sample_rate: None,
                hardware_latency_ms: 0.0,
                manual_offset_ms: 0.0,
                sink_id: String::new(),
                engine_now_ms,
                timeline_start_engine_ms: None,
            }
        }
    }

    pub fn wake_lock_acquire(&self) -> Result<u64, String> {
        self.wake_locks
            .lock()
            .map_err(|_| "WakeLock poisoned".to_string())?
            .acquire()
    }

    pub fn wake_lock_release(&self, token: u64) {
        if let Ok(mut mgr) = self.wake_locks.lock() {
            mgr.release(token);
        }
    }

    pub fn audio_set_backing_assignment(
        &self,
        device_id: String,
        assignment: ChannelAssignment,
    ) -> Result<BusRouteResolution, String> {
        let devices = list_audio_devices();
        let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
        a.devices = devices;
        a.router
            .set_bus_assignment(AudioBusId::BackingTrack, device_id, assignment);
        let routing = a.router.resolve(AudioBusId::BackingTrack, &a.devices);
        if let Some(queues) = &a.queues {
            let _ = queues
                .cmd_tx
                .push(RtCommand::SetBackingAssignment(routing.resolved_assignment));
        }
        Ok(routing)
    }

    pub fn backing_load(&self, req: BackingLoadRequest) -> Result<BackingLoadResult, String> {
        self.backing_load_with_progress(req, |_| {})
    }

    /// Primary-stem-first backing load with real decode progress/ETA and parallel background
    /// decoding for secondary (muted) stems so entering Live Practice feels near-instant.
    pub fn backing_load_with_progress<F>(
        &self,
        req: BackingLoadRequest,
        on_progress: F,
    ) -> Result<BackingLoadResult, String>
    where
        F: Fn(BackingLoadProgressDto) + Send + Sync + 'static,
    {
        let on_progress = Arc::new(on_progress);
        let gen = self.backing_load_generation.fetch_add(1, Ordering::SeqCst) + 1;

        let dto: BeatMapV1Dto = serde_json::from_str(&req.beat_map_json)
            .map_err(|e| format!("Invalid BeatMapV1 JSON: {e}"))?;
        let rate = clamp_playback_rate(req.playback_rate.unwrap_or(1.0));
        let timeline = BeatMapTimeline::from_dto(&dto, rate)?;

        let mix = req.stem_mix.unwrap_or_default().clamped();
        let click_style = req.click_style.unwrap_or_default();
        let start_track_sec = req.start_track_sec.unwrap_or(0.0);

        let orig_path = req
            .original_path
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let no_drums_path = req
            .no_drums_path
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let drums_path = req
            .drums_path
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        #[derive(Clone, Copy, PartialEq, Eq)]
        enum StemSlot {
            NoDrums,
            Original,
            Drums,
        }

        let primary_slot = if no_drums_path.is_some() && (mix.no_drums > 0.0 || orig_path.is_none()) {
            Some(StemSlot::NoDrums)
        } else if orig_path.is_some() {
            Some(StemSlot::Original)
        } else if drums_path.is_some() {
            Some(StemSlot::Drums)
        } else {
            None
        };

        let secondary_orig = if primary_slot != Some(StemSlot::Original) {
            orig_path.clone()
        } else {
            None
        };
        let secondary_no_drums = if primary_slot != Some(StemSlot::NoDrums) {
            no_drums_path.clone()
        } else {
            None
        };
        let secondary_drums = if primary_slot != Some(StemSlot::Drums) {
            drums_path.clone()
        } else {
            None
        };
        let has_secondary =
            secondary_orig.is_some() || secondary_no_drums.is_some() || secondary_drums.is_some();

        let mut stems = BackingStems::default();
        if let Some(slot) = primary_slot {
            let (path_ref, phase_label) = match slot {
                StemSlot::NoDrums => (no_drums_path.as_ref().unwrap(), "Loading drumless audio…"),
                StemSlot::Original => (orig_path.as_ref().unwrap(), "Loading track audio…"),
                StemSlot::Drums => (drums_path.as_ref().unwrap(), "Loading drums stem…"),
            };
            let t0 = Instant::now();
            let prog_cb = Arc::clone(&on_progress);
            prog_cb(BackingLoadProgressDto {
                phase: phase_label.to_string(),
                progress01: 0.0,
                eta_sec: None,
                ready_to_play: false,
                secondary_loading: has_secondary,
            });
            let decoded = decode_audio_file_with_progress(path_ref, |p| {
                let elapsed = t0.elapsed().as_secs_f64();
                let eta_sec = if p >= 0.08 && elapsed >= 0.15 {
                    Some(((elapsed * (1.0 - p)) / p).max(0.0))
                } else {
                    None
                };
                prog_cb(BackingLoadProgressDto {
                    phase: phase_label.to_string(),
                    progress01: p.clamp(0.0, 1.0),
                    eta_sec,
                    ready_to_play: false,
                    secondary_loading: has_secondary,
                });
            })?;
            match slot {
                StemSlot::NoDrums => stems.no_drums = Some(decoded),
                StemSlot::Original => stems.original = Some(decoded),
                StemSlot::Drums => stems.drums = Some(decoded),
            }
        }

        let result = BackingLoadResult {
            duration_sec: timeline.duration_sec(),
            beat_count: timeline.beat_count(),
            has_original: orig_path.is_some(),
            has_no_drums: no_drums_path.is_some(),
            has_drums: drums_path.is_some(),
        };

        {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            if self.backing_load_generation.load(Ordering::SeqCst) == gen {
                if let Some(queues) = &a.queues {
                    let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
                        timeline: Box::new(timeline.clone()),
                        stems: stems.clone(),
                        mix,
                        click_style,
                        start_track_sec,
                    });
                }
                a.backing_staged =
                    Some((Box::new(timeline), stems, mix, click_style, start_track_sec));
            }
        }

        on_progress(BackingLoadProgressDto {
            phase: if has_secondary {
                "Loading other stems…".to_string()
            } else {
                "Ready".to_string()
            },
            progress01: 1.0,
            eta_sec: None,
            ready_to_play: true,
            secondary_loading: has_secondary,
        });

        if has_secondary {
            let audio_arc = Arc::clone(&self.audio);
            let gen_arc = Arc::clone(&self.backing_load_generation);
            let prog_bg = Arc::clone(&on_progress);
            thread::spawn(move || {
                let (bg_orig, bg_no_drums, bg_drums) = thread::scope(|s| {
                    let h_orig = secondary_orig
                        .as_ref()
                        .map(|p| s.spawn(move || decode_audio_file_with_progress(p, |_| {}).ok()));
                    let h_nd = secondary_no_drums
                        .as_ref()
                        .map(|p| s.spawn(move || decode_audio_file_with_progress(p, |_| {}).ok()));
                    let h_dr = secondary_drums
                        .as_ref()
                        .map(|p| s.spawn(move || decode_audio_file_with_progress(p, |_| {}).ok()));
                    (
                        h_orig.and_then(|h| h.join().ok().flatten()),
                        h_nd.and_then(|h| h.join().ok().flatten()),
                        h_dr.and_then(|h| h.join().ok().flatten()),
                    )
                });

                if gen_arc.load(Ordering::SeqCst) != gen {
                    return;
                }

                if let Ok(mut a) = audio_arc.lock() {
                    if gen_arc.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    if let Some(staged) = &mut a.backing_staged {
                        if let Some(s) = bg_orig {
                            staged.1.original = Some(s);
                        }
                        if let Some(s) = bg_no_drums {
                            staged.1.no_drums = Some(s);
                        }
                        if let Some(s) = bg_drums {
                            staged.1.drums = Some(s);
                        }
                        let merged = staged.1.clone();
                        if let Some(queues) = &a.queues {
                            let _ = queues.cmd_tx.push(RtCommand::BackingUpdateStems(merged));
                        }
                    }
                }

                prog_bg(BackingLoadProgressDto {
                    phase: "All stems ready".to_string(),
                    progress01: 1.0,
                    eta_sec: None,
                    ready_to_play: true,
                    secondary_loading: false,
                });
            });
        }

        Ok(result)
    }

    pub fn backing_unload(&self) {
        self.backing_load_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut a) = self.audio.lock() {
            a.backing_running = false;
            a.backing_staged = None;
            a.backing_loop = None;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingUnload);
            }
        }
    }

    pub fn backing_start(&self) -> Result<BackingStartResult, String> {
        let devices = list_audio_devices();
        let (backing_routing, click_routing, staged, loop_range) = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.devices = devices;
            let backing_routing = a.router.resolve(AudioBusId::BackingTrack, &a.devices);
            let click_routing = a.router.resolve(AudioBusId::Click, &a.devices);
            let staged = a
                .backing_staged
                .clone()
                .ok_or_else(|| "No backing track loaded.".to_string())?;
            (backing_routing, click_routing, staged, a.backing_loop)
        };

        if backing_routing.resolved_device_id.is_empty() {
            return Err("No CoreAudio output device available.".to_string());
        }

        let dev_sr = self
            .audio
            .lock()
            .ok()
            .and_then(|a| {
                a.devices
                    .iter()
                    .find(|d| d.device_id == backing_routing.resolved_device_id)
                    .map(|d| d.sample_rate)
            })
            .unwrap_or(48_000.0);
        let (stream, queues) = open_audio_stream(
            &backing_routing.resolved_device_id,
            self.timebase,
            click_routing.resolved_assignment,
            dev_sr,
        )?;
        let sample_rate = stream.sample_rate;
        let hardware_latency_ms = stream.hardware_latency_ms;
        let start_engine_ms = self.timebase.now_engine_ms() + START_LEAD_MS;
        let playback_rate = staged.0.playback_rate();
        let start_track_sec = staged.4;

        let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
            timeline: staged.0,
            stems: staged.1,
            mix: staged.2,
            click_style: staged.3,
            start_track_sec,
        });
        let _ = queues.cmd_tx.push(RtCommand::BackingSetLoop(loop_range));
        let _ = queues.cmd_tx.push(RtCommand::BackingStart {
            start_engine_ms,
            start_track_sec,
            backing_assignment: backing_routing.resolved_assignment,
            click_assignment: click_routing.resolved_assignment,
        });

        let old_stream = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.backing_running = true;
            a.control.is_running = true;
            a.control.sample_rate = Some(sample_rate);
            a.control.hardware_latency_ms = hardware_latency_ms;
            a.control.timeline_start_engine_ms = Some(start_engine_ms);
            a.queues = Some(queues);
            a.stream.replace(stream)
        };
        drop(old_stream);

        Ok(BackingStartResult {
            start_engine_ms,
            start_track_sec,
            playback_rate,
            sample_rate,
            hardware_latency_ms,
            backing_routing,
            click_routing,
        })
    }

    pub fn backing_stop(&self) {
        let (old_stream, emit_cb) = if let Ok(mut a) = self.audio.lock() {
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingStop);
            }
            a.backing_running = false;
            a.control.is_running = false;
            a.queues = None;
            (a.stream.take(), a.clock_listener.clone())
        } else {
            (None, None)
        };
        drop(old_stream);
        if let Some(cb) = emit_cb {
            cb(ClockIpcEvent::Stopped);
        }
    }

    pub fn backing_seek(&self, track_time_sec: f64) {
        if let Ok(mut a) = self.audio.lock() {
            if let Some(staged) = &mut a.backing_staged {
                staged.4 = track_time_sec;
            }
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingSeek(track_time_sec));
            }
        }
    }

    pub fn backing_set_loop(&self, loop_range: Option<BackingLoopRange>) {
        if let Ok(mut a) = self.audio.lock() {
            a.backing_loop = loop_range;
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingSetLoop(loop_range));
            }
        }
    }

    pub fn backing_set_rate(&self, rate: f64) {
        let clamped = clamp_playback_rate(rate);
        if let Ok(mut a) = self.audio.lock() {
            if let Some(staged) = &mut a.backing_staged {
                staged.0.set_playback_rate(clamped);
            }
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingSetRate(clamped));
            }
        }
    }

    pub fn backing_set_stem_mix(&self, mix: BackingStemMix) {
        let clamped = mix.clamped();
        if let Ok(mut a) = self.audio.lock() {
            if let Some(staged) = &mut a.backing_staged {
                staged.2 = clamped;
            }
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingSetStemMix(clamped));
            }
        }
    }

    pub fn backing_set_click_style(&self, style: BackingClickStyle) {
        if let Ok(mut a) = self.audio.lock() {
            if let Some(staged) = &mut a.backing_staged {
                staged.3 = style;
            }
            if let Some(queues) = &a.queues {
                let _ = queues.cmd_tx.push(RtCommand::BackingSetClickStyle(style));
            }
        }
    }

    /// Hot-swap the active `BeatMapTimeline` without reloading stems or interrupting playback.
    pub fn backing_update_beatmap(&self, beat_map_json: String) -> Result<(), String> {
        let dto: BeatMapV1Dto = serde_json::from_str(&beat_map_json)
            .map_err(|e| format!("Invalid BeatMapV1 JSON: {e}"))?;
        let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
        let rate = a
            .backing_staged
            .as_ref()
            .map(|s| s.0.playback_rate())
            .unwrap_or(1.0);
        let timeline = BeatMapTimeline::from_dto(&dto, rate)?;
        if let Some(queues) = &a.queues {
            let _ = queues
                .cmd_tx
                .push(RtCommand::BackingUpdateTimeline(Box::new(timeline.clone())));
        }
        if let Some(staged) = &mut a.backing_staged {
            staged.0 = Box::new(timeline);
        }
        Ok(())
    }

    fn reopen_stream_for_running_clock(&self, routing: &BusRouteResolution) -> Result<(), String> {
        if routing.resolved_device_id.is_empty() {
            return Err("No CoreAudio output device available.".to_string());
        }
        let cfg = {
            let a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            (
                a.control.bpm,
                a.control.time_signature,
                a.control.subdivision,
                a.control.accent_downbeat,
                a.control.volume,
                a.control.muted,
                a.control.manual_offset_ms,
            )
        };
        let dev_sr = self
            .audio
            .lock()
            .ok()
            .and_then(|a| {
                a.devices
                    .iter()
                    .find(|d| d.device_id == routing.resolved_device_id)
                    .map(|d| d.sample_rate)
            })
            .unwrap_or(48_000.0);
        let (stream, queues) = open_audio_stream(
            &routing.resolved_device_id,
            self.timebase,
            routing.resolved_assignment,
            dev_sr,
        )?;
        let start_engine_ms = self.timebase.now_engine_ms() + START_LEAD_MS;
        let _ = queues.cmd_tx.push(RtCommand::Start {
            start_engine_ms,
            bpm: cfg.0,
            time_signature: cfg.1,
            subdivision: cfg.2,
            accent_downbeat: cfg.3,
            volume: cfg.4,
            muted: cfg.5,
            manual_offset_ms: cfg.6,
            assignment: routing.resolved_assignment,
        });
        let old_stream = {
            let mut a = self.audio.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            a.control.sample_rate = Some(stream.sample_rate);
            a.control.hardware_latency_ms = stream.hardware_latency_ms;
            a.control.timeline_start_engine_ms = Some(start_engine_ms);
            a.queues = Some(queues);
            a.stream.replace(stream)
        };
        drop(old_stream);
        Ok(())
    }
}

impl Drop for DrumsEngine {
    fn drop(&mut self) {
        self.dispatcher_stop.store(true, Ordering::Relaxed);
        if let Ok(mut slot) = self.dispatcher_thread.lock() {
            if let Some(handle) = slot.take() {
                let _ = handle.join();
            }
        }
        self.clock_stop();
        self.midi_disconnect();
    }
}

fn open_audio_stream(
    device_id: &str,
    timebase: MachTimebase,
    assignment: ChannelAssignment,
    initial_sample_rate: f64,
) -> Result<(NativeAudioStreamHandle, Arc<RtSharedQueues>), String> {
    let queues = Arc::new(RtSharedQueues {
        cmd_tx: SpscQueue::new(),
        evt_rx: SpscQueue::new(),
    });
    let queues_rt = Arc::clone(&queues);
    let rt_state = Mutex::new(RtRenderState::new(timebase, assignment, initial_sample_rate));

    let stream = NativeAudioStreamHandle::start(
        device_id,
        Box::new(move |buffers, sample_rate, _now_ht, output_ht, hardware_latency_ms| {
            // Uncontended RT-only lock (nothing outside the IOProc ever locks rt_state).
            if let Ok(mut st) = rt_state.try_lock() {
                st.process_block(&queues_rt, buffers, sample_rate, output_ht, hardware_latency_ms);
            }
        }),
    )?;

    Ok((stream, queues))
}

fn handle_audio_devices_changed(audio_arc: &Arc<Mutex<AudioState>>, timebase: MachTimebase) {
    let devices = list_audio_devices();
    let (routing, dev_cb, clock_cb, reopen_info) = {
        let Ok(mut a) = audio_arc.lock() else {
            return;
        };
        a.devices = devices.clone();
        let routing = a.router.resolve(AudioBusId::Click, &a.devices);
        if let Some(queues) = &a.queues {
            let _ = queues
                .cmd_tx
                .push(RtCommand::SetAssignment(routing.resolved_assignment));
        }
        let reopen_info = if a.control.is_running && !routing.resolved_device_id.is_empty() {
            Some((
                routing.resolved_device_id.clone(),
                routing.resolved_assignment,
                a.control.bpm,
                a.control.time_signature,
                a.control.subdivision,
                a.control.accent_downbeat,
                a.control.volume,
                a.control.muted,
                a.control.manual_offset_ms,
            ))
        } else {
            None
        };
        (
            routing,
            a.devices_listener.clone(),
            a.clock_listener.clone(),
            reopen_info,
        )
    };

    if let Some((dev_id, assign, bpm, ts, sub, accent, vol, muted, off)) = reopen_info {
        let dev_sr = devices
            .iter()
            .find(|d| d.device_id == dev_id)
            .map(|d| d.sample_rate)
            .unwrap_or(48_000.0);
        if let Ok((stream, queues)) = open_audio_stream(&dev_id, timebase, assign, dev_sr) {
            let start_engine_ms = timebase.now_engine_ms() + START_LEAD_MS;
            let _ = queues.cmd_tx.push(RtCommand::Start {
                start_engine_ms,
                bpm,
                time_signature: ts,
                subdivision: sub,
                accent_downbeat: accent,
                volume: vol,
                muted,
                manual_offset_ms: off,
                assignment: assign,
            });
            let old = if let Ok(mut a) = audio_arc.lock() {
                a.control.sample_rate = Some(stream.sample_rate);
                a.control.hardware_latency_ms = stream.hardware_latency_ms;
                a.control.timeline_start_engine_ms = Some(start_engine_ms);
                a.queues = Some(queues);
                a.stream.replace(stream)
            } else {
                None
            };
            drop(old);
        }
    }

    if let Some(cb) = dev_cb {
        cb(AudioOutputsChangedDto {
            devices,
            routing: routing.clone(),
        });
    }
    if let Some(cb) = clock_cb {
        cb(ClockIpcEvent::RoutingChanged { routing });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backing_audio::DecodedStem;
    use crate::beat_map::{
        BeatMapBeatDto, BeatMapDownbeatInfoDto, BeatMapGridInfoDto, BeatMapV1Dto,
    };

    #[test]
    fn rt_render_keeps_backing_and_click_on_disjoint_channels() {
        let tb = MachTimebase::new(0, 1, 1);
        let mut rt = RtRenderState::new(tb, ChannelAssignment::Stereo { left: 2, right: 3 }, 48_000.0);
        let queues = RtSharedQueues {
            cmd_tx: SpscQueue::new(),
            evt_rx: SpscQueue::new(),
        };

        // Constant 0.5 stereo backing stem at 48 kHz
        let frames = 48_000usize;
        let mut stereo = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            stereo.push(0.5_f32);
            stereo.push(-0.5_f32);
        }
        let stem = Arc::new(DecodedStem {
            sample_rate: 48_000.0,
            frames,
            interleaved_stereo: stereo,
        });
        let dto = BeatMapV1Dto {
            schema_version: 1,
            id: "bm-1".into(),
            track_id: "trk-1".into(),
            revision: 1,
            duration_sec: 1.0,
            global_offset_ms: 0.0,
            grid_info: BeatMapGridInfoDto { median_bpm: 120.0 },
            downbeat_info: BeatMapDownbeatInfoDto { meter: 4 },
            time_signatures: vec![],
            beats: vec![
                BeatMapBeatDto { time_sec: 0.0, confidence: 1.0, is_downbeat: true, bar_index: 0, beat_in_bar: 0 },
                BeatMapBeatDto { time_sec: 0.5, confidence: 1.0, is_downbeat: false, bar_index: 0, beat_in_bar: 1 },
            ],
            flagged_regions: vec![],
        };
        let tl = BeatMapTimeline::from_dto(&dto, 1.0).unwrap();

        let _ = queues.cmd_tx.push(RtCommand::BackingLoad {
            timeline: Box::new(tl),
            stems: BackingStems {
                no_drums: Some(stem),
                ..Default::default()
            },
            mix: BackingStemMix {
                original: 0.0,
                no_drums: 1.0,
                drums: 0.0,
                click: 0.8,
            },
            click_style: BackingClickStyle {
                accent_downbeat: false,
                mute_in_flagged_silence: true,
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

        let n_frames = 256usize;
        let mut interleaved = vec![0.0_f32; n_frames * 4];
        let mut descs = [DrumsAudioBufferDesc {
            data: interleaved.as_mut_ptr(),
            num_channels: 4,
            num_frames: n_frames as u32,
        }];
        rt.process_block(&queues, &mut descs, 48_000.0, 0, 2.0);

        // Ch 0 (L) and Ch 1 (R) receive opposite-polarity backing signal through STFT stretcher,
        // while Ch 2 & 3 carry identical click pulses with zero bleed onto backing channels.
        let left_peak = (0..n_frames)
            .map(|i| interleaved[i * 4])
            .fold(0.0_f32, |a, b| if b.abs() > a.abs() { b } else { a });
        let right_peak = (0..n_frames)
            .map(|i| interleaved[i * 4 + 1])
            .fold(0.0_f32, |a, b| if b.abs() > a.abs() { b } else { a });
        assert!(left_peak > 0.2, "expected positive backing L peak, got {left_peak}");
        assert!(right_peak < -0.2, "expected negative backing R peak, got {right_peak}");
        let click_peak = (0..n_frames)
            .map(|i| interleaved[i * 4 + 2].abs())
            .fold(0.0_f32, f32::max);
        assert!(click_peak > 0.1, "expected click pulse on ch 2/3, got {click_peak}");
        for i in 0..n_frames {
            assert!((interleaved[i * 4] + interleaved[i * 4 + 1]).abs() < 1e-4, "expected L == -R");
            assert_eq!(interleaved[i * 4 + 2], interleaved[i * 4 + 3]);
        }
    }

    #[test]
    fn test_tone_override_routes_to_backing_channels_without_bleeding_to_click() {
        let tb = MachTimebase::new(0, 1, 1);
        let mut rt = RtRenderState::new(tb, ChannelAssignment::Stereo { left: 2, right: 3 }, 48_000.0);
        let queues = RtSharedQueues {
            cmd_tx: SpscQueue::new(),
            evt_rx: SpscQueue::new(),
        };

        let _ = queues
            .cmd_tx
            .push(RtCommand::TriggerTestTone(Some(ChannelAssignment::Stereo {
                left: 0,
                right: 1,
            })));

        let n_frames = 256usize;
        let mut interleaved = vec![0.0_f32; n_frames * 4];
        let mut descs = [DrumsAudioBufferDesc {
            data: interleaved.as_mut_ptr(),
            num_channels: 4,
            num_frames: n_frames as u32,
        }];
        rt.process_block(&queues, &mut descs, 48_000.0, 0, 2.0);

        let backing_peak = (0..n_frames)
            .map(|i| interleaved[i * 4].abs())
            .fold(0.0_f32, f32::max);
        let click_peak = (0..n_frames)
            .map(|i| interleaved[i * 4 + 2].abs())
            .fold(0.0_f32, f32::max);
        assert!(backing_peak > 0.05, "expected test tone on ch 0/1, got {backing_peak}");
        assert_eq!(click_peak, 0.0, "expected zero test tone bleed onto click ch 2/3");
    }
}

#[cfg(test)]
#[path = "e2e_pipeline_tests.rs"]
mod e2e_pipeline_tests;

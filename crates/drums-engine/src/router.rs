use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Logical output buses owned by `AudioBusRouter`.
/// Desktop M1/M2 actively route `Click`; `BackingTrack`, `Cue`, and `Stems` are reserved for M3.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioBusId {
    Click,
    BackingTrack,
    Cue,
    Stems,
}

/// Physical 0-based channel assignment for a logical audio bus.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum ChannelAssignment {
    Stereo { left: usize, right: usize },
    Mono { channel: usize },
}

impl ChannelAssignment {
    pub fn default_for_channel_count(channel_count: usize) -> Self {
        if channel_count >= 2 {
            Self::Stereo { left: 0, right: 1 }
        } else {
            Self::Mono { channel: 0 }
        }
    }

    pub fn is_valid_for(&self, channel_count: usize) -> bool {
        if channel_count == 0 {
            return false;
        }
        match *self {
            Self::Stereo { left, right } => left < channel_count && right < channel_count,
            Self::Mono { channel } => channel < channel_count,
        }
    }

    pub fn active_channels(&self, out: &mut [usize; 2]) -> usize {
        match *self {
            Self::Stereo { left, right } => {
                if left == right {
                    out[0] = left;
                    1
                } else {
                    out[0] = left;
                    out[1] = right;
                    2
                }
            }
            Self::Mono { channel } => {
                out[0] = channel;
                1
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub device_id: String,
    pub label: String,
    pub is_default: bool,
    pub channel_count: usize,
    pub channel_names: Vec<String>,
    pub sample_rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusRouteResolution {
    pub requested_device_id: String,
    pub resolved_device_id: String,
    pub resolved_device_name: String,
    pub resolved_channel_count: usize,
    pub requested_assignment: ChannelAssignment,
    pub resolved_assignment: ChannelAssignment,
    pub fallback_reason: Option<String>,
}

/// Manages per-device logical bus routing with graceful default-stereo fallback
/// while preserving mappings for temporarily disconnected devices.
#[derive(Debug, Clone)]
pub struct AudioBusRouter {
    requested_device_id: String,
    mappings: HashMap<(AudioBusId, String), ChannelAssignment>,
}

impl Default for AudioBusRouter {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioBusRouter {
    pub fn new() -> Self {
        Self {
            requested_device_id: String::new(),
            mappings: HashMap::new(),
        }
    }

    pub fn requested_device_id(&self) -> &str {
        &self.requested_device_id
    }

    pub fn set_output_device(&mut self, device_id: String) {
        self.requested_device_id = device_id;
    }

    pub fn set_bus_assignment(
        &mut self,
        bus: AudioBusId,
        device_id: String,
        assignment: ChannelAssignment,
    ) {
        let key = normalize_device_key(&device_id);
        self.mappings.insert((bus, key), assignment);
    }

    pub fn get_bus_assignment(&self, bus: AudioBusId, device_id: &str) -> Option<ChannelAssignment> {
        let key = normalize_device_key(device_id);
        self.mappings.get(&(bus, key)).copied()
    }

    pub fn resolve(
        &self,
        bus: AudioBusId,
        devices: &[AudioOutputDevice],
    ) -> BusRouteResolution {
        let req_id = self.requested_device_id.clone();
        let default_device = devices.iter().find(|d| d.is_default).or_else(|| devices.first());

        let (resolved_device, device_fallback) = if req_id.is_empty() {
            match default_device {
                Some(d) => (Some(d), None),
                None => (None, Some("No CoreAudio output devices available.".to_string())),
            }
        } else if let Some(found) = devices.iter().find(|d| d.device_id == req_id) {
            (Some(found), None)
        } else {
            match default_device {
                Some(d) => (
                    Some(d),
                    Some(format!(
                        "Saved audio device disconnected; falling back to {}.",
                        d.label
                    )),
                ),
                None => (
                    None,
                    Some("Saved audio device disconnected and no default output is available.".to_string()),
                ),
            }
        };

        let Some(device) = resolved_device else {
            let default_assignment = ChannelAssignment::Stereo { left: 0, right: 1 };
            return BusRouteResolution {
                requested_device_id: req_id,
                resolved_device_id: String::new(),
                resolved_device_name: "None".to_string(),
                resolved_channel_count: 0,
                requested_assignment: default_assignment,
                resolved_assignment: default_assignment,
                fallback_reason: device_fallback,
            };
        };

        let lookup_key = if device_fallback.is_some() {
            normalize_device_key(&device.device_id)
        } else if req_id.is_empty() {
            self.mappings
                .get(&(bus, "default".to_string()))
                .map(|_| "default".to_string())
                .unwrap_or_else(|| normalize_device_key(&device.device_id))
        } else {
            normalize_device_key(&req_id)
        };

        let requested_assignment = self
            .mappings
            .get(&(bus, lookup_key))
            .copied()
            .unwrap_or_else(|| ChannelAssignment::default_for_channel_count(device.channel_count));

        let (resolved_assignment, channel_fallback) =
            if requested_assignment.is_valid_for(device.channel_count) {
                (requested_assignment, None)
            } else {
                let fallback = ChannelAssignment::default_for_channel_count(device.channel_count);
                let reason = format!(
                    "Saved channel mapping exceeds {} ({} ch); falling back to default output.",
                    device.label, device.channel_count
                );
                (fallback, Some(reason))
            };

        let fallback_reason = match (device_fallback, channel_fallback) {
            (Some(a), Some(b)) => Some(format!("{a} {b}")),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        BusRouteResolution {
            requested_device_id: req_id,
            resolved_device_id: device.device_id.clone(),
            resolved_device_name: device.label.clone(),
            resolved_channel_count: device.channel_count,
            requested_assignment,
            resolved_assignment,
            fallback_reason,
        }
    }
}

fn normalize_device_key(device_id: &str) -> String {
    if device_id.is_empty() {
        "default".to_string()
    } else {
        device_id.to_string()
    }
}

/// Mixes a mono bus signal additively onto only the specified 0-based physical channels.
#[inline]
pub fn mix_mono_to_channels(
    mono: &[f32],
    active_channels: &[usize],
    mut write_sample: impl FnMut(usize, usize, f32),
) {
    for &ch in active_channels {
        for (frame_idx, &sample) in mono.iter().enumerate() {
            write_sample(ch, frame_idx, sample);
        }
    }
}

/// Mixes a stereo bus signal additively onto the assigned stereo pair or summed mono channel.
#[inline]
pub fn mix_stereo_to_channels(
    left: &[f32],
    right: &[f32],
    assignment: ChannelAssignment,
    mut write_sample: impl FnMut(usize, usize, f32),
) {
    let n = left.len().min(right.len());
    match assignment {
        ChannelAssignment::Stereo { left: ch_l, right: ch_r } => {
            for frame_idx in 0..n {
                write_sample(ch_l, frame_idx, left[frame_idx]);
                write_sample(ch_r, frame_idx, right[frame_idx]);
            }
        }
        ChannelAssignment::Mono { channel } => {
            for frame_idx in 0..n {
                write_sample(channel, frame_idx, 0.5 * (left[frame_idx] + right[frame_idx]));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scarlett_16ch() -> AudioOutputDevice {
        AudioOutputDevice {
            device_id: "scarlett-16i16".to_string(),
            label: "Scarlett 16i16 4th Gen".to_string(),
            is_default: false,
            channel_count: 16,
            channel_names: (1..=16).map(|i| format!("Playback {i}")).collect(),
            sample_rate: 48_000.0,
        }
    }

    fn builtin_stereo() -> AudioOutputDevice {
        AudioOutputDevice {
            device_id: "builtin-speakers".to_string(),
            label: "MacBook Pro Speakers".to_string(),
            is_default: true,
            channel_count: 2,
            channel_names: vec!["Left".into(), "Right".into()],
            sample_rate: 48_000.0,
        }
    }

    fn mono_headset() -> AudioOutputDevice {
        AudioOutputDevice {
            device_id: "mono-device".to_string(),
            label: "Mono Headset".to_string(),
            is_default: true,
            channel_count: 1,
            channel_names: vec!["Mono".into()],
            sample_rate: 48_000.0,
        }
    }

    #[test]
    fn scarlett_stereo_and_mono_click_routing() {
        let mut router = AudioBusRouter::new();
        let devices = vec![builtin_stereo(), scarlett_16ch()];

        router.set_output_device("scarlett-16i16".into());
        router.set_bus_assignment(
            AudioBusId::Click,
            "scarlett-16i16".into(),
            ChannelAssignment::Stereo { left: 2, right: 3 },
        );
        let res = router.resolve(AudioBusId::Click, &devices);
        assert_eq!(res.resolved_device_id, "scarlett-16i16");
        assert_eq!(
            res.resolved_assignment,
            ChannelAssignment::Stereo { left: 2, right: 3 }
        );
        assert!(res.fallback_reason.is_none());

        router.set_bus_assignment(
            AudioBusId::Click,
            "scarlett-16i16".into(),
            ChannelAssignment::Mono { channel: 2 },
        );
        let res_mono = router.resolve(AudioBusId::Click, &devices);
        assert_eq!(
            res_mono.resolved_assignment,
            ChannelAssignment::Mono { channel: 2 }
        );
    }

    #[test]
    fn disconnect_falls_back_and_reconnect_restores_mapping() {
        let mut router = AudioBusRouter::new();
        router.set_output_device("scarlett-16i16".into());
        router.set_bus_assignment(
            AudioBusId::Click,
            "scarlett-16i16".into(),
            ChannelAssignment::Stereo { left: 2, right: 3 },
        );

        let disconnected = vec![builtin_stereo()];
        let fallback = router.resolve(AudioBusId::Click, &disconnected);
        assert_eq!(fallback.resolved_device_id, "builtin-speakers");
        assert_eq!(
            fallback.resolved_assignment,
            ChannelAssignment::Stereo { left: 0, right: 1 }
        );
        assert!(fallback.fallback_reason.is_some());

        // Reconnect restores original 3-4 mapping seamlessly.
        let reconnected = vec![builtin_stereo(), scarlett_16ch()];
        let restored = router.resolve(AudioBusId::Click, &reconnected);
        assert_eq!(restored.resolved_device_id, "scarlett-16i16");
        assert_eq!(
            restored.resolved_assignment,
            ChannelAssignment::Stereo { left: 2, right: 3 }
        );
        assert!(restored.fallback_reason.is_none());
    }

    #[test]
    fn out_of_range_and_single_channel_fallbacks() {
        let mut router = AudioBusRouter::new();
        router.set_output_device("builtin-speakers".into());
        router.set_bus_assignment(
            AudioBusId::Click,
            "builtin-speakers".into(),
            ChannelAssignment::Stereo { left: 6, right: 7 },
        );
        let res = router.resolve(AudioBusId::Click, &[builtin_stereo()]);
        assert_eq!(
            res.resolved_assignment,
            ChannelAssignment::Stereo { left: 0, right: 1 }
        );
        assert!(res.fallback_reason.is_some());

        let mut mono_router = AudioBusRouter::new();
        let res_mono = mono_router.resolve(AudioBusId::Click, &[mono_headset()]);
        assert_eq!(
            res_mono.resolved_assignment,
            ChannelAssignment::Mono { channel: 0 }
        );
        assert!(res_mono.fallback_reason.is_none());
        mono_router.set_output_device("missing".into());
        assert!(mono_router
            .resolve(AudioBusId::Click, &[mono_headset()])
            .fallback_reason
            .is_some());
    }

    #[test]
    fn mix_isolates_assigned_channels() {
        let mono = [0.25_f32, 0.5_f32, -0.25_f32];
        let mut out = vec![vec![0.0_f32; 3]; 16];
        mix_mono_to_channels(&mono, &[2, 3], |ch, frame, sample| {
            out[ch][frame] += sample;
        });

        for (ch, frames) in out.iter().enumerate() {
            if ch == 2 || ch == 3 {
                assert_eq!(frames.as_slice(), &mono);
            } else {
                assert!(frames.iter().all(|&s| s == 0.0));
            }
        }
    }

    #[test]
    fn backing_and_click_buses_stay_disjoint() {
        let left = [0.2_f32, 0.4_f32];
        let right = [-0.2_f32, -0.4_f32];
        let click = [0.9_f32, -0.9_f32];
        let mut out = vec![vec![0.0_f32; 2]; 16];
        mix_stereo_to_channels(
            &left,
            &right,
            ChannelAssignment::Stereo { left: 0, right: 1 },
            |ch, frame, sample| out[ch][frame] += sample,
        );
        mix_mono_to_channels(&click, &[2, 3], |ch, frame, sample| {
            out[ch][frame] += sample;
        });

        assert_eq!(out[0], left);
        assert_eq!(out[1], right);
        assert_eq!(out[2], click);
        assert_eq!(out[3], click);
        for ch in 4..16 {
            assert!(out[ch].iter().all(|&s| s == 0.0));
        }
    }
}

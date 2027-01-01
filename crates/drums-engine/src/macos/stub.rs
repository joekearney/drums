use std::time::{SystemTime, UNIX_EPOCH};

use crate::router::AudioOutputDevice;

#[derive(Debug, Clone)]
pub struct MidiPortInfoNative {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub is_input: bool,
}

pub struct DrumsAudioBufferDesc {
    pub data: *mut f32,
    pub num_channels: u32,
    pub num_frames: u32,
}

pub fn mach_absolute_time() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

pub fn mach_timebase_info() -> (u32, u32) {
    (1, 1)
}

pub fn wake_lock_acquire() -> Result<u32, i32> {
    Err(-1)
}

pub fn wake_lock_release(_id: u32) {}

pub fn list_audio_devices() -> Vec<AudioOutputDevice> {
    Vec::new()
}

pub struct MidiCallbacks {
    pub on_packet: Box<dyn Fn(&str, &str, u64, &[u8]) + Send + Sync>,
    pub on_ports_changed: Box<dyn Fn(Vec<MidiPortInfoNative>, Vec<MidiPortInfoNative>) + Send + Sync>,
}

pub struct NativeMidiHandle;

impl NativeMidiHandle {
    pub fn start(_cbs: MidiCallbacks) -> Option<Self> {
        None
    }

    pub fn send(&self, _output_id: &str, _bytes: &[u8], _host_time: u64) -> Result<(), i32> {
        Err(-1)
    }
}

pub struct NativeAudioDeviceListener;

impl NativeAudioDeviceListener {
    pub fn register(_cb: Box<dyn Fn() + Send + Sync>) -> Option<Self> {
        None
    }
}

pub type AudioRenderFn = dyn Fn(&mut [DrumsAudioBufferDesc], f64, u64, u64, f64) + Send + Sync;

pub struct NativeAudioStreamHandle {
    pub sample_rate: f64,
    pub hardware_latency_ms: f64,
}

impl NativeAudioStreamHandle {
    pub fn start(_device_uid: &str, _render_fn: Box<AudioRenderFn>) -> Result<Self, String> {
        Err("CoreAudio is only available on macOS".to_string())
    }
}

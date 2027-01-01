use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_void};
use std::ptr;

use crate::router::AudioOutputDevice;

#[derive(Debug, Clone)]
pub struct MidiPortInfoNative {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub is_input: bool,
}

#[repr(C)]
struct DrumsMidiPortInfoC {
    id: [c_char; 64],
    name: [c_char; 256],
    manufacturer: [c_char; 256],
    is_input: bool,
}

#[repr(C)]
struct DrumsAudioDeviceInfoC {
    device_id: [c_char; 256],
    label: [c_char; 256],
    is_default: bool,
    channel_count: u32,
    channel_names: [[c_char; 64]; 64],
    sample_rate: c_double,
}

#[repr(C)]
pub struct DrumsAudioBufferDesc {
    pub data: *mut f32,
    pub num_channels: u32,
    pub num_frames: u32,
}

pub enum DrumsMidiBridge {}
pub enum DrumsAudioListener {}
pub enum DrumsAudioStream {}

type DrumsMidiPacketCb = extern "C" fn(
    ctx: *mut c_void,
    port_id: *const c_char,
    port_name: *const c_char,
    host_time: u64,
    bytes: *const u8,
    len: u32,
);

type DrumsMidiPortsChangedCb = extern "C" fn(
    ctx: *mut c_void,
    inputs: *const DrumsMidiPortInfoC,
    input_count: u32,
    outputs: *const DrumsMidiPortInfoC,
    output_count: u32,
);

type DrumsAudioDevicesChangedCb = extern "C" fn(ctx: *mut c_void);

type DrumsAudioRenderCb = extern "C" fn(
    ctx: *mut c_void,
    buffers: *mut DrumsAudioBufferDesc,
    buffer_count: u32,
    sample_rate: c_double,
    now_host_time: u64,
    output_host_time: u64,
    hardware_latency_ms: c_double,
);

extern "C" {
    fn drums_mach_absolute_time() -> u64;
    fn drums_mach_timebase_info(out_numer: *mut u32, out_denom: *mut u32);

    fn drums_wake_lock_acquire(out_assertion_id: *mut u32) -> i32;
    fn drums_wake_lock_release(assertion_id: u32);

    fn drums_midi_start(
        packet_cb: DrumsMidiPacketCb,
        ports_cb: DrumsMidiPortsChangedCb,
        user_ctx: *mut c_void,
    ) -> *mut DrumsMidiBridge;
    fn drums_midi_stop(bridge: *mut DrumsMidiBridge);
    fn drums_midi_send(
        bridge: *mut DrumsMidiBridge,
        output_id: *const c_char,
        bytes: *const u8,
        len: u32,
        host_time: u64,
    ) -> i32;

    fn drums_audio_list_devices(
        out_devices: *mut *mut DrumsAudioDeviceInfoC,
        out_count: *mut u32,
    ) -> i32;
    fn drums_audio_free_devices(devices: *mut DrumsAudioDeviceInfoC);

    fn drums_audio_register_device_listener(
        cb: DrumsAudioDevicesChangedCb,
        ctx: *mut c_void,
    ) -> *mut DrumsAudioListener;
    fn drums_audio_unregister_device_listener(listener: *mut DrumsAudioListener);

    fn drums_audio_stream_start(
        device_uid_utf8: *const c_char,
        render_cb: DrumsAudioRenderCb,
        user_ctx: *mut c_void,
        out_sample_rate: *mut c_double,
        out_latency_ms: *mut c_double,
    ) -> *mut DrumsAudioStream;
    fn drums_audio_stream_stop(stream: *mut DrumsAudioStream);
}

fn c_buf_to_string(buf: &[c_char]) -> String {
    unsafe {
        CStr::from_ptr(buf.as_ptr())
            .to_string_lossy()
            .into_owned()
    }
}

pub fn mach_absolute_time() -> u64 {
    unsafe { drums_mach_absolute_time() }
}

pub fn mach_timebase_info() -> (u32, u32) {
    let mut numer = 1u32;
    let mut denom = 1u32;
    unsafe { drums_mach_timebase_info(&mut numer, &mut denom) };
    (numer.max(1), denom.max(1))
}

pub fn wake_lock_acquire() -> Result<u32, i32> {
    let mut id = 0u32;
    let rc = unsafe { drums_wake_lock_acquire(&mut id) };
    if rc == 0 {
        Ok(id)
    } else {
        Err(rc)
    }
}

pub fn wake_lock_release(id: u32) {
    unsafe { drums_wake_lock_release(id) };
}

pub fn list_audio_devices() -> Vec<AudioOutputDevice> {
    let mut ptr_devices: *mut DrumsAudioDeviceInfoC = ptr::null_mut();
    let mut count = 0u32;
    let rc = unsafe { drums_audio_list_devices(&mut ptr_devices, &mut count) };
    if rc != 0 || ptr_devices.is_null() || count == 0 {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(count as usize);
    unsafe {
        let slice = std::slice::from_raw_parts(ptr_devices, count as usize);
        for d in slice {
            let named = (d.channel_count as usize).min(64);
            let mut channel_names = Vec::with_capacity(named);
            for i in 0..named {
                channel_names.push(c_buf_to_string(&d.channel_names[i]));
            }
            out.push(AudioOutputDevice {
                device_id: c_buf_to_string(&d.device_id),
                label: c_buf_to_string(&d.label),
                is_default: d.is_default,
                channel_count: d.channel_count as usize,
                channel_names,
                sample_rate: d.sample_rate,
            });
        }
        drums_audio_free_devices(ptr_devices);
    }
    out
}

pub struct MidiCallbacks {
    pub on_packet: Box<dyn Fn(&str, &str, u64, &[u8]) + Send + Sync>,
    pub on_ports_changed: Box<dyn Fn(Vec<MidiPortInfoNative>, Vec<MidiPortInfoNative>) + Send + Sync>,
}

extern "C" fn midi_packet_trampoline(
    ctx: *mut c_void,
    port_id: *const c_char,
    port_name: *const c_char,
    host_time: u64,
    bytes: *const u8,
    len: u32,
) {
    if ctx.is_null() || bytes.is_null() || len == 0 {
        return;
    }
    unsafe {
        let cbs = &*(ctx as *const MidiCallbacks);
        let id = CStr::from_ptr(port_id).to_string_lossy();
        let name = CStr::from_ptr(port_name).to_string_lossy();
        let data = std::slice::from_raw_parts(bytes, len as usize);
        (cbs.on_packet)(&id, &name, host_time, data);
    }
}

extern "C" fn midi_ports_trampoline(
    ctx: *mut c_void,
    inputs: *const DrumsMidiPortInfoC,
    input_count: u32,
    outputs: *const DrumsMidiPortInfoC,
    output_count: u32,
) {
    if ctx.is_null() {
        return;
    }
    unsafe {
        let cbs = &*(ctx as *const MidiCallbacks);
        let in_vec = if !inputs.is_null() && input_count > 0 {
            std::slice::from_raw_parts(inputs, input_count as usize)
                .iter()
                .map(|p| MidiPortInfoNative {
                    id: c_buf_to_string(&p.id),
                    name: c_buf_to_string(&p.name),
                    manufacturer: c_buf_to_string(&p.manufacturer),
                    is_input: p.is_input,
                })
                .collect()
        } else {
            Vec::new()
        };
        let out_vec = if !outputs.is_null() && output_count > 0 {
            std::slice::from_raw_parts(outputs, output_count as usize)
                .iter()
                .map(|p| MidiPortInfoNative {
                    id: c_buf_to_string(&p.id),
                    name: c_buf_to_string(&p.name),
                    manufacturer: c_buf_to_string(&p.manufacturer),
                    is_input: p.is_input,
                })
                .collect()
        } else {
            Vec::new()
        };
        (cbs.on_ports_changed)(in_vec, out_vec);
    }
}

pub struct NativeMidiHandle {
    raw: *mut DrumsMidiBridge,
    _cbs: Box<MidiCallbacks>,
}

unsafe impl Send for NativeMidiHandle {}
unsafe impl Sync for NativeMidiHandle {}

impl NativeMidiHandle {
    pub fn start(cbs: MidiCallbacks) -> Option<Self> {
        let mut boxed = Box::new(cbs);
        let ctx_ptr = (&mut *boxed as *mut MidiCallbacks).cast::<c_void>();
        let raw = unsafe { drums_midi_start(midi_packet_trampoline, midi_ports_trampoline, ctx_ptr) };
        if raw.is_null() {
            None
        } else {
            Some(Self { raw, _cbs: boxed })
        }
    }

    pub fn send(&self, output_id: &str, bytes: &[u8], host_time: u64) -> Result<(), i32> {
        let c_id = CString::new(output_id).map_err(|_| -10)?;
        let rc = unsafe {
            drums_midi_send(self.raw, c_id.as_ptr(), bytes.as_ptr(), bytes.len() as u32, host_time)
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }
}

impl Drop for NativeMidiHandle {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { drums_midi_stop(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

pub struct NativeAudioDeviceListener {
    raw: *mut DrumsAudioListener,
    _cb: Box<Box<dyn Fn() + Send + Sync>>,
}

unsafe impl Send for NativeAudioDeviceListener {}
unsafe impl Sync for NativeAudioDeviceListener {}

extern "C" fn audio_devices_changed_trampoline(ctx: *mut c_void) {
    if ctx.is_null() {
        return;
    }
    unsafe {
        let cb = &*(ctx as *const Box<dyn Fn() + Send + Sync>);
        cb();
    }
}

impl NativeAudioDeviceListener {
    pub fn register(cb: Box<dyn Fn() + Send + Sync>) -> Option<Self> {
        let mut boxed = Box::new(cb);
        let ctx_ptr = (&mut *boxed as *mut Box<dyn Fn() + Send + Sync>).cast::<c_void>();
        let raw = unsafe { drums_audio_register_device_listener(audio_devices_changed_trampoline, ctx_ptr) };
        if raw.is_null() {
            None
        } else {
            Some(Self { raw, _cb: boxed })
        }
    }
}

impl Drop for NativeAudioDeviceListener {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { drums_audio_unregister_device_listener(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

pub type AudioRenderFn =
    dyn Fn(&mut [DrumsAudioBufferDesc], f64, u64, u64, f64) + Send + Sync;

extern "C" fn audio_render_trampoline(
    ctx: *mut c_void,
    buffers: *mut DrumsAudioBufferDesc,
    buffer_count: u32,
    sample_rate: c_double,
    now_host_time: u64,
    output_host_time: u64,
    hardware_latency_ms: c_double,
) {
    if ctx.is_null() || buffers.is_null() || buffer_count == 0 {
        return;
    }
    unsafe {
        let cb = &*(ctx as *const Box<AudioRenderFn>);
        let slice = std::slice::from_raw_parts_mut(buffers, buffer_count as usize);
        cb(slice, sample_rate, now_host_time, output_host_time, hardware_latency_ms);
    }
}

pub struct NativeAudioStreamHandle {
    raw: *mut DrumsAudioStream,
    _cb: Box<Box<AudioRenderFn>>,
    pub sample_rate: f64,
    pub hardware_latency_ms: f64,
}

unsafe impl Send for NativeAudioStreamHandle {}
unsafe impl Sync for NativeAudioStreamHandle {}

impl NativeAudioStreamHandle {
    pub fn start(device_uid: &str, render_fn: Box<AudioRenderFn>) -> Result<Self, String> {
        let c_uid = CString::new(device_uid).map_err(|e| e.to_string())?;
        let mut boxed = Box::new(render_fn);
        let ctx_ptr = (&mut *boxed as *mut Box<AudioRenderFn>).cast::<c_void>();
        let mut sr = 48_000.0_f64;
        let mut lat = 0.0_f64;
        let raw = unsafe {
            drums_audio_stream_start(
                c_uid.as_ptr(),
                audio_render_trampoline,
                ctx_ptr,
                &mut sr,
                &mut lat,
            )
        };
        if raw.is_null() {
            return Err(format!(
                "Failed to start CoreAudio HAL stream on device '{}'",
                if device_uid.is_empty() {
                    "System Default"
                } else {
                    device_uid
                }
            ));
        }
        Ok(Self {
            raw,
            _cb: boxed,
            sample_rate: sr,
            hardware_latency_ms: lat,
        })
    }
}

impl Drop for NativeAudioStreamHandle {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { drums_audio_stream_stop(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_audio_device_enumeration_succeeds() {
        let devices = list_audio_devices();
        // Smoke test: macOS test hosts typically have at least one output device,
        // and we must never panic even on headless runners with zero devices.
        for dev in &devices {
            assert!(!dev.device_id.is_empty());
            assert!(dev.channel_count > 0);
            assert!(dev.sample_rate > 0.0);
        }
    }
}

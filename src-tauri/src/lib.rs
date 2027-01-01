use std::sync::Arc;

use drums_engine::{
    AudioOutputDevice, BusRouteResolution, ChannelAssignment, ClockDiagnosticsDto, ClockIpcEvent,
    ClockStartResult, DrumsEngine, MidiIpcEvent, MidiPortDto, TimeSignature,
};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MidiConnectResponse {
    inputs: Vec<MidiPortDto>,
    outputs: Vec<MidiPortDto>,
}

#[tauri::command]
fn engine_ping(engine: State<'_, Arc<DrumsEngine>>) -> f64 {
    engine.now_engine_ms()
}

#[tauri::command]
fn midi_connect(
    engine: State<'_, Arc<DrumsEngine>>,
    on_event: Channel<MidiIpcEvent>,
) -> Result<MidiConnectResponse, String> {
    let listener = Arc::new(move |event: MidiIpcEvent| {
        let _ = on_event.send(event);
    });
    let (inputs, outputs) = engine.midi_connect(listener)?;
    Ok(MidiConnectResponse { inputs, outputs })
}

#[tauri::command]
fn midi_disconnect(engine: State<'_, Arc<DrumsEngine>>) {
    engine.midi_disconnect();
}

#[tauri::command]
fn midi_set_enabled_inputs(engine: State<'_, Arc<DrumsEngine>>, ids: Option<Vec<String>>) {
    engine.midi_set_enabled_inputs(ids);
}

#[tauri::command]
fn midi_send(
    engine: State<'_, Arc<DrumsEngine>>,
    output_id: String,
    bytes: Vec<u8>,
    timestamp_engine_ms: Option<f64>,
) -> Result<(), String> {
    engine.midi_send(&output_id, &bytes, timestamp_engine_ms)
}

#[tauri::command]
fn audio_list_outputs(engine: State<'_, Arc<DrumsEngine>>) -> Vec<AudioOutputDevice> {
    engine.audio_list_outputs()
}

#[tauri::command]
fn audio_get_routing(engine: State<'_, Arc<DrumsEngine>>) -> BusRouteResolution {
    engine.audio_get_routing()
}

#[tauri::command]
fn audio_set_output_device(
    engine: State<'_, Arc<DrumsEngine>>,
    device_id: String,
) -> Result<BusRouteResolution, String> {
    engine.audio_set_output_device(device_id)
}

#[tauri::command]
fn audio_set_click_assignment(
    engine: State<'_, Arc<DrumsEngine>>,
    device_id: String,
    assignment: ChannelAssignment,
) -> Result<BusRouteResolution, String> {
    engine.audio_set_click_assignment(device_id, assignment)
}

#[tauri::command]
fn audio_play_test_tone(engine: State<'_, Arc<DrumsEngine>>) -> Result<(), String> {
    engine.audio_play_test_tone()
}

#[tauri::command]
fn clock_subscribe(
    engine: State<'_, Arc<DrumsEngine>>,
    on_event: Channel<ClockIpcEvent>,
) {
    let listener = Arc::new(move |event: ClockIpcEvent| {
        let _ = on_event.send(event);
    });
    engine.set_clock_listener(listener);
}

#[tauri::command]
fn clock_start(engine: State<'_, Arc<DrumsEngine>>) -> Result<ClockStartResult, String> {
    engine.clock_start()
}

#[tauri::command]
fn clock_stop(engine: State<'_, Arc<DrumsEngine>>) {
    engine.clock_stop();
}

#[tauri::command]
fn clock_set_bpm(engine: State<'_, Arc<DrumsEngine>>, bpm: f64) {
    engine.clock_set_bpm(bpm);
}

#[tauri::command]
fn clock_set_time_signature(
    engine: State<'_, Arc<DrumsEngine>>,
    time_signature: TimeSignature,
) {
    engine.clock_set_time_signature(time_signature);
}

#[tauri::command]
fn clock_set_subdivision(engine: State<'_, Arc<DrumsEngine>>, subdivision: u8) {
    engine.clock_set_subdivision(subdivision);
}

#[tauri::command]
fn clock_set_accent_downbeat(engine: State<'_, Arc<DrumsEngine>>, enabled: bool) {
    engine.clock_set_accent_downbeat(enabled);
}

#[tauri::command]
fn clock_set_volume(engine: State<'_, Arc<DrumsEngine>>, volume: f64) {
    engine.clock_set_volume(volume);
}

#[tauri::command]
fn clock_set_muted(engine: State<'_, Arc<DrumsEngine>>, muted: bool) {
    engine.clock_set_muted(muted);
}

#[tauri::command]
fn clock_set_manual_offset_ms(engine: State<'_, Arc<DrumsEngine>>, offset_ms: f64) {
    engine.clock_set_manual_offset_ms(offset_ms);
}

#[tauri::command]
fn clock_get_diagnostics(engine: State<'_, Arc<DrumsEngine>>) -> ClockDiagnosticsDto {
    engine.clock_get_diagnostics()
}

#[tauri::command]
fn wake_lock_acquire(engine: State<'_, Arc<DrumsEngine>>) -> Result<u64, String> {
    engine.wake_lock_acquire()
}

#[tauri::command]
fn wake_lock_release(engine: State<'_, Arc<DrumsEngine>>, token: u64) {
    engine.wake_lock_release(token);
}

fn wire_device_listener(app: AppHandle, engine: Arc<DrumsEngine>) {
    engine.set_audio_devices_listener(Arc::new(move |payload| {
        let _ = app.emit("audio-outputs-changed", payload);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let engine = DrumsEngine::new();
    let engine_for_setup = Arc::clone(&engine);

    tauri::Builder::default()
        .manage(engine)
        .setup(move |app| {
            wire_device_listener(app.handle().clone(), Arc::clone(&engine_for_setup));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            engine_ping,
            midi_connect,
            midi_disconnect,
            midi_set_enabled_inputs,
            midi_send,
            audio_list_outputs,
            audio_get_routing,
            audio_set_output_device,
            audio_set_click_assignment,
            audio_play_test_tone,
            clock_subscribe,
            clock_start,
            clock_stop,
            clock_set_bpm,
            clock_set_time_signature,
            clock_set_subdivision,
            clock_set_accent_downbeat,
            clock_set_volume,
            clock_set_muted,
            clock_set_manual_offset_ms,
            clock_get_diagnostics,
            wake_lock_acquire,
            wake_lock_release,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Drums — Timing Coach desktop app");
}

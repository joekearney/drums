mod track_library;

use std::sync::Arc;

use drums_engine::{
    AudioBusId, AudioOutputDevice, BackingClickStyle, BackingLoadRequest, BackingLoadResult,
    BackingLoopRange, BackingStartResult, BackingStemMix, BusRouteResolution, ChannelAssignment,
    ClockDiagnosticsDto, ClockIpcEvent, ClockStartResult, DrumsEngine, MidiIpcEvent, MidiPortDto,
    TimeSignature,
};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};
use track_library::{LocalStemPathsDto, TrackSummaryDto};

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
fn audio_get_backing_routing(engine: State<'_, Arc<DrumsEngine>>) -> BusRouteResolution {
    engine.audio_get_backing_routing()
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
fn audio_play_test_tone(
    engine: State<'_, Arc<DrumsEngine>>,
    bus: Option<AudioBusId>,
) -> Result<(), String> {
    engine.audio_play_test_tone_for_bus(bus.unwrap_or(AudioBusId::Click))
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
fn audio_set_backing_assignment(
    engine: State<'_, Arc<DrumsEngine>>,
    device_id: String,
    assignment: ChannelAssignment,
) -> Result<BusRouteResolution, String> {
    engine.audio_set_backing_assignment(device_id, assignment)
}

#[tauri::command]
async fn backing_load(
    app: AppHandle,
    engine: State<'_, Arc<DrumsEngine>>,
    request: BackingLoadRequest,
) -> Result<BackingLoadResult, String> {
    let eng = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || {
        eng.backing_load_with_progress(request, move |progress| {
            let _ = app.emit("backing-load-progress", progress);
        })
    })
    .await
    .map_err(|e| format!("backing_load task failed: {e}"))?
}

#[tauri::command]
fn backing_unload(engine: State<'_, Arc<DrumsEngine>>) {
    engine.backing_unload();
}

#[tauri::command]
fn backing_start(engine: State<'_, Arc<DrumsEngine>>) -> Result<BackingStartResult, String> {
    engine.backing_start()
}

#[tauri::command]
fn backing_stop(engine: State<'_, Arc<DrumsEngine>>) {
    engine.backing_stop();
}

#[tauri::command]
fn backing_seek(engine: State<'_, Arc<DrumsEngine>>, track_time_sec: f64) {
    engine.backing_seek(track_time_sec);
}

#[tauri::command]
fn backing_set_loop(
    engine: State<'_, Arc<DrumsEngine>>,
    loop_range: Option<BackingLoopRange>,
) {
    engine.backing_set_loop(loop_range);
}

#[tauri::command]
fn backing_set_rate(engine: State<'_, Arc<DrumsEngine>>, rate: f64) {
    engine.backing_set_rate(rate);
}

#[tauri::command]
fn backing_set_stem_mix(engine: State<'_, Arc<DrumsEngine>>, mix: BackingStemMix) {
    engine.backing_set_stem_mix(mix);
}

#[tauri::command]
fn backing_set_click_style(engine: State<'_, Arc<DrumsEngine>>, style: BackingClickStyle) {
    engine.backing_set_click_style(style);
}

#[tauri::command]
fn backing_update_beatmap(
    engine: State<'_, Arc<DrumsEngine>>,
    beat_map_json: String,
) -> Result<(), String> {
    engine.backing_update_beatmap(beat_map_json)
}

#[tauri::command]
fn wake_lock_acquire(engine: State<'_, Arc<DrumsEngine>>) -> Result<u64, String> {
    engine.wake_lock_acquire()
}

#[tauri::command]
fn wake_lock_release(engine: State<'_, Arc<DrumsEngine>>, token: u64) {
    engine.wake_lock_release(token);
}

#[tauri::command]
async fn library_list_tracks() -> Result<Vec<TrackSummaryDto>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = track_library::resolve_tracks_root();
        track_library::list_tracks_in_dir(&root)
    })
    .await
    .map_err(|e| format!("library_list_tracks task failed: {e}"))?
}

#[tauri::command]
async fn library_get_track(track_id: String) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = track_library::resolve_tracks_root();
        track_library::get_track_in_dir(&root, &track_id)
    })
    .await
    .map_err(|e| format!("library_get_track task failed: {e}"))?
}

#[tauri::command]
async fn library_pick_local_file() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(track_library::pick_local_audio_file)
        .await
        .map_err(|e| format!("library_pick_local_file task failed: {e}"))?
}

#[tauri::command]
async fn library_import_local_file(app: AppHandle, source_path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || track_library::import_local_file(&app, &source_path))
        .await
        .map_err(|e| format!("library_import_local_file task failed: {e}"))?
}

#[tauri::command]
async fn library_get_beatmap(track_id: String, rev: Option<u32>) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = track_library::resolve_tracks_root();
        track_library::get_beatmap_in_dir(&root, &track_id, rev)
    })
    .await
    .map_err(|e| format!("library_get_beatmap task failed: {e}"))?
}

#[tauri::command]
async fn library_save_beatmap(beat_map: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = track_library::resolve_tracks_root();
        track_library::save_beatmap_in_dir(&root, beat_map)
    })
    .await
    .map_err(|e| format!("library_save_beatmap task failed: {e}"))?
}

#[tauri::command]
async fn library_resolve_beatmap(track_id: String, request: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || track_library::resolve_beatmap(&track_id, &request))
        .await
        .map_err(|e| format!("library_resolve_beatmap task failed: {e}"))?
}

#[tauri::command]
async fn library_start_separation(
    app: AppHandle,
    track_id: String,
    tier: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        track_library::start_stem_separation(&app, &track_id, &tier)
    })
    .await
    .map_err(|e| format!("library_start_separation task failed: {e}"))?
}

#[tauri::command]
async fn library_get_local_stem_paths(track_id: String) -> Result<LocalStemPathsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = track_library::resolve_tracks_root();
        track_library::get_local_stem_paths_in_dir(&root, &track_id)
    })
    .await
    .map_err(|e| format!("library_get_local_stem_paths task failed: {e}"))?
}

#[tauri::command]
async fn library_read_peaks(track_id: String) -> Result<Option<Vec<u8>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = track_library::resolve_tracks_root();
        track_library::read_peaks_in_dir(&root, &track_id)
    })
    .await
    .map_err(|e| format!("library_read_peaks task failed: {e}"))?
}

#[tauri::command]
async fn library_export_v51_wav(
    app: AppHandle,
    track_id: String,
    accent_downbeat: bool,
    out_dir: Option<String>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        track_library::export_v51_wav(&app, &track_id, accent_downbeat, out_dir.as_deref())
    })
    .await
    .map_err(|e| format!("library_export_v51_wav task failed: {e}"))?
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
            audio_get_backing_routing,
            audio_set_output_device,
            audio_set_click_assignment,
            audio_set_backing_assignment,
            audio_play_test_tone,
            backing_load,
            backing_unload,
            backing_start,
            backing_stop,
            backing_seek,
            backing_set_loop,
            backing_set_rate,
            backing_set_stem_mix,
            backing_set_click_style,
            backing_update_beatmap,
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
            library_list_tracks,
            library_get_track,
            library_pick_local_file,
            library_import_local_file,
            library_get_beatmap,
            library_save_beatmap,
            library_resolve_beatmap,
            library_start_separation,
            library_get_local_stem_paths,
            library_read_peaks,
            library_export_v51_wav,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Drums — Timing Coach desktop app");
}

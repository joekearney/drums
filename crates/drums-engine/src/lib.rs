pub mod backing_audio;
pub mod beat_map;
pub mod click_synth;
pub mod engine;
pub mod midi_framing;
pub mod router;
pub mod spsc;
pub mod timebase;
pub mod timeline;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(not(target_os = "macos"))]
#[path = "macos/stub.rs"]
pub mod macos;

pub use backing_audio::{BackingClickStyle, BackingLoopRange, BackingStemMix, BackingStems, DecodedStem};
pub use beat_map::{BeatMapTimeline, BeatMapV1Dto};
pub use engine::{
    AudioOutputsChangedDto, BackingLoadRequest, BackingLoadResult, BackingStartResult,
    ClockDiagnosticsDto, ClockIpcEvent, ClockStartResult, DrumsEngine, MidiIpcEvent, MidiPortDto,
};
pub use router::{AudioBusId, AudioBusRouter, AudioOutputDevice, BusRouteResolution, ChannelAssignment};
pub use timebase::MachTimebase;
pub use timeline::{BeatAccent, BeatSnapshot, BeatTimeline, TempoSegment, TimeSignature};

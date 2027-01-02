import type { DrumSynth, DrumSynthOptions } from '../core/audio';
import type {
  AudioClockOptions,
  AudioOutputProvider,
  BackingTrackClock,
  ClockSource,
} from '../core/clock';
import type { MidiTransport } from '../core/midi';
import type { SettingsStore, StorageRepository } from '../core/storage';

export type PlatformKind = 'web' | 'desktop';

export interface PlatformCapabilities {
  readonly kind: PlatformKind;
  readonly supportsAudioOutputSelection: boolean;
  readonly supportsWakeLock: boolean;
  readonly multiChannelAudio: boolean;
  readonly supportsBackingTrack: boolean;
  readonly supportsLocalStemCache: boolean;
}

export interface WakeLockAdapter {
  readonly supported: boolean;
  /** Acquire a screen wake lock. Returns an async release function; invokes onRelease if the OS drops it. */
  acquire(onRelease?: () => void): Promise<() => Promise<void>>;
}

export interface TakeStorageHandle {
  readonly repo: StorageRepository;
  readonly mode: 'indexeddb' | 'memory';
  readonly unavailableReason: string | null;
}

export interface PlatformServices {
  readonly capabilities: PlatformCapabilities;
  createMidiTransport(): MidiTransport;
  createAudioClock(options?: AudioClockOptions): ClockSource;
  createBackingTrackClock?(options?: AudioClockOptions): BackingTrackClock;
  createDrumSynth(options?: DrumSynthOptions): DrumSynth;
  readonly audioOutputs: AudioOutputProvider;
  createTakeStorage(): TakeStorageHandle;
  readonly settings: SettingsStore;
  readonly wakeLock: WakeLockAdapter;
}

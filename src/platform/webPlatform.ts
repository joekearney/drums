import { WebAudioDrumSynth } from '../core/audio';
import {
  WebAudioBackingTrackClock,
  WebAudioClock,
  type AudioOutputDeviceInfo,
  type AudioOutputProvider,
} from '../core/clock';
import { WebMidiTransport } from '../core/midi';
import {
  InMemorySessionStore,
  IndexedDbSessionStore,
  LocalStorageSettingsStore,
} from '../core/storage';
import type { PlatformServices, TakeStorageHandle, WakeLockAdapter } from './types';
import { WebPlexCatalog } from './webPlexCatalog';
import { WebLocalTrackLibrary } from './webTrackLibrary';

function detectSupportsAudioOutputSelection(): boolean {
  if (typeof AudioContext === 'undefined') {
    return false;
  }
  return 'setSinkId' in AudioContext.prototype;
}

function detectSupportsWakeLock(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'wakeLock' in navigator &&
    typeof navigator.wakeLock?.request === 'function'
  );
}

function createWebAudioOutputProvider(): AudioOutputProvider {
  return {
    supportsOutputSelection: detectSupportsAudioOutputSelection,
    async listOutputs(): Promise<readonly AudioOutputDeviceInfo[]> {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.enumerateDevices !== 'function'
      ) {
        return [];
      }
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        // Hide redacted entries (empty deviceId) and duplicate 'default' rows; System Default is always offered via ''.
        return devices
          .filter((d) => d.kind === 'audiooutput' && d.deviceId !== '' && d.deviceId !== 'default')
          .map((d) => ({
            deviceId: d.deviceId,
            label: d.label || d.deviceId,
            isDefault: false,
          }));
      } catch {
        return [];
      }
    },
    subscribeDeviceChange(listener: () => void): () => void {
      const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
      if (
        !mediaDevices ||
        typeof mediaDevices.addEventListener !== 'function' ||
        typeof mediaDevices.removeEventListener !== 'function'
      ) {
        return () => {};
      }
      const handleChange = () => {
        listener();
      };
      mediaDevices.addEventListener('devicechange', handleChange);
      return () => {
        mediaDevices.removeEventListener('devicechange', handleChange);
      };
    },
  };
}

function createWebWakeLockAdapter(): WakeLockAdapter {
  const supported = detectSupportsWakeLock();
  return {
    supported,
    async acquire(onRelease?: () => void): Promise<() => Promise<void>> {
      if (!supported) {
        return async () => {};
      }
      const sentinel = await navigator.wakeLock.request('screen');
      const handleRelease = () => {
        onRelease?.();
      };
      if (onRelease) {
        sentinel.addEventListener('release', handleRelease);
      }
      let released = false;
      return async () => {
        if (released) {
          return;
        }
        released = true;
        if (onRelease) {
          sentinel.removeEventListener('release', handleRelease);
        }
        await sentinel.release();
      };
    },
  };
}

function createWebTakeStorage(): TakeStorageHandle {
  if (typeof globalThis.indexedDB !== 'undefined') {
    return {
      repo: new IndexedDbSessionStore(),
      mode: 'indexeddb',
      unavailableReason: null,
    };
  }
  return {
    repo: new InMemorySessionStore(),
    mode: 'memory',
    unavailableReason: 'IndexedDB is unavailable; takes are kept in memory for this tab only.',
  };
}

export function createWebPlatform(): PlatformServices {
  const supportsAudioOutputSelection = detectSupportsAudioOutputSelection();
  const wakeLock = createWebWakeLockAdapter();
  const audioOutputs = createWebAudioOutputProvider();
  const trackLibrary = new WebLocalTrackLibrary();
  const plexCatalog = new WebPlexCatalog();
  const settings = new LocalStorageSettingsStore();

  return {
    capabilities: {
      kind: 'web',
      supportsAudioOutputSelection,
      supportsWakeLock: wakeLock.supported,
      multiChannelAudio: false,
      supportsBackingTrack: true,
      supportsLocalStemCache: false,
      supportsPlexCatalog: false,
    },
    createMidiTransport: () => new WebMidiTransport(),
    createAudioClock: (options) => new WebAudioClock(options),
    createBackingTrackClock: (options) => new WebAudioBackingTrackClock(options),
    createDrumSynth: (options) => new WebAudioDrumSynth(options),
    audioOutputs,
    createTakeStorage: createWebTakeStorage,
    trackLibrary,
    plexCatalog,
    settings,
    wakeLock,
  };
}

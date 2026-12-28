import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WebAudioClock,
  clampBpm,
  type AudioOutputDeviceInfo,
  type BeatEvent,
  type BeatSnapshot,
  type ClickSubdivision,
  type ClockDiagnostics,
  type ClockState,
  type TimeSignature,
} from '../core/clock';
import { loadClockPreferences, saveClockPreferences } from '../core/storage';

const PREFERRED_AUDIO_OUTPUT_PATTERN = /v51|roland/i;

export interface ClockControllerState extends ClockState {
  readonly lastBeatEvent: BeatEvent | null;
  readonly audioOutputs: readonly AudioOutputDeviceInfo[];
  readonly sinkError: string | null;
  readonly start: () => Promise<void>;
  readonly stop: () => void;
  readonly toggle: () => void;
  readonly setBpm: (bpm: number) => void;
  readonly nudgeBpm: (delta: number) => void;
  readonly setTimeSignature: (ts: TimeSignature) => void;
  readonly setSubdivision: (subdivision: ClickSubdivision) => void;
  readonly setAccentDownbeat: (enabled: boolean) => void;
  readonly setVolume: (volume: number) => void;
  readonly setMuted: (muted: boolean) => void;
  readonly setManualOffsetMs: (offsetMs: number) => void;
  readonly setSinkId: (sinkId: string) => Promise<void>;
  readonly refreshAudioOutputs: () => Promise<void>;
  readonly getBeatAtTimestamp: (tsMs: number) => BeatSnapshot;
  readonly getDiagnostics: () => ClockDiagnostics;
}

function shouldIgnoreSpacebar(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') {
    return true;
  }
  return target.isContentEditable;
}

export function isPreferredAudioOutput(label: string): boolean {
  return PREFERRED_AUDIO_OUTPUT_PATTERN.test(label);
}

export interface UseClockOptions {
  readonly spacebarEnabled?: boolean;
}

export function useClock(options?: UseClockOptions): ClockControllerState {
  const spacebarEnabledRef = useRef(options?.spacebarEnabled ?? true);
  spacebarEnabledRef.current = options?.spacebarEnabled ?? true;

  const initialPrefs = useMemo(() => loadClockPreferences(), []);
  const clockRef = useRef<WebAudioClock | null>(null);
  if (!clockRef.current) {
    clockRef.current = new WebAudioClock({
      bpm: initialPrefs.bpm,
      timeSignature: initialPrefs.timeSignature,
      subdivision: initialPrefs.subdivision,
      accentDownbeat: initialPrefs.accentDownbeat,
      volume: initialPrefs.volume,
      muted: initialPrefs.muted,
      manualOffsetMs: initialPrefs.manualOffsetMs,
      sinkId: initialPrefs.sinkId,
    });
  }

  const [state, setState] = useState<ClockState>(() => clockRef.current!.getState());
  const [lastBeatEvent, setLastBeatEvent] = useState<BeatEvent | null>(null);
  const [audioOutputs, setAudioOutputs] = useState<readonly AudioOutputDeviceInfo[]>([]);
  const [sinkError, setSinkError] = useState<string | null>(null);

  useEffect(() => {
    const clock = clockRef.current!;
    const unsubState = clock.onStateChange(() => {
      setState(clock.getState());
    });
    const unsubBeat = clock.onBeat((event) => {
      setLastBeatEvent(event);
    });
    return () => {
      unsubState();
      unsubBeat();
      clock.dispose();
    };
  }, []);

  useEffect(() => {
    saveClockPreferences({
      schemaVersion: 1,
      bpm: state.bpm,
      timeSignature: state.timeSignature,
      subdivision: state.subdivision,
      accentDownbeat: state.accentDownbeat,
      volume: state.volume,
      muted: state.muted,
      manualOffsetMs: state.manualOffsetMs,
      sinkId: state.sinkId,
    });
  }, [
    state.bpm,
    state.timeSignature,
    state.subdivision,
    state.accentDownbeat,
    state.volume,
    state.muted,
    state.manualOffsetMs,
    state.sinkId,
  ]);

  const refreshAudioOutputs = useCallback(async () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== 'function'
    ) {
      setAudioOutputs([]);
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs: AudioOutputDeviceInfo[] = devices
        .filter((d) => d.kind === 'audiooutput')
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || (d.deviceId === 'default' ? 'System Default' : `Output ${idx + 1}`),
          isDefault: d.deviceId === 'default',
        }));
      setAudioOutputs(outputs);
    } catch {
      setAudioOutputs([]);
    }
  }, []);

  useEffect(() => {
    void refreshAudioOutputs();
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== 'function') {
      return;
    }
    const handleChange = () => {
      void refreshAudioOutputs();
    };
    mediaDevices.addEventListener('devicechange', handleChange);
    return () => {
      mediaDevices.removeEventListener('devicechange', handleChange);
    };
  }, [refreshAudioOutputs]);

  const start = useCallback(async () => {
    const clock = clockRef.current;
    if (!clock) return;
    await clock.start();
  }, []);

  const stop = useCallback(() => {
    clockRef.current?.stop();
    setLastBeatEvent(null);
  }, []);

  const toggle = useCallback(() => {
    const clock = clockRef.current;
    if (!clock) return;
    if (clock.getState().isRunning) {
      clock.stop();
      setLastBeatEvent(null);
    } else {
      void clock.start();
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!spacebarEnabledRef.current) {
        return;
      }
      if (
        event.code !== 'Space' ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (shouldIgnoreSpacebar(event.target)) {
        return;
      }
      event.preventDefault();
      toggle();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toggle]);

  const setBpm = useCallback((bpm: number) => {
    clockRef.current?.setBpm(bpm);
  }, []);

  const nudgeBpm = useCallback((delta: number) => {
    const clock = clockRef.current;
    if (!clock) return;
    clock.setBpm(clampBpm(clock.getState().bpm + delta));
  }, []);

  const setTimeSignature = useCallback((ts: TimeSignature) => {
    clockRef.current?.setTimeSignature(ts);
  }, []);

  const setSubdivision = useCallback((subdivision: ClickSubdivision) => {
    clockRef.current?.setSubdivision(subdivision);
  }, []);

  const setAccentDownbeat = useCallback((enabled: boolean) => {
    clockRef.current?.setAccentDownbeat(enabled);
  }, []);

  const setVolume = useCallback((volume: number) => {
    clockRef.current?.setVolume(volume);
  }, []);

  const setMuted = useCallback((muted: boolean) => {
    clockRef.current?.setMuted(muted);
  }, []);

  const setManualOffsetMs = useCallback((offsetMs: number) => {
    clockRef.current?.setManualOffsetMs(offsetMs);
  }, []);

  const setSinkId = useCallback(async (sinkId: string) => {
    const clock = clockRef.current;
    if (!clock) return;
    setSinkError(null);
    try {
      await clock.setSinkId(sinkId);
    } catch (err) {
      setSinkError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const getBeatAtTimestamp = useCallback((tsMs: number): BeatSnapshot => {
    return clockRef.current!.getBeatAtTimestamp(tsMs);
  }, []);

  const getDiagnostics = useCallback((): ClockDiagnostics => {
    return clockRef.current!.getDiagnostics();
  }, []);

  return {
    ...state,
    lastBeatEvent,
    audioOutputs,
    sinkError,
    start,
    stop,
    toggle,
    setBpm,
    nudgeBpm,
    setTimeSignature,
    setSubdivision,
    setAccentDownbeat,
    setVolume,
    setMuted,
    setManualOffsetMs,
    setSinkId,
    refreshAudioOutputs,
    getBeatAtTimestamp,
    getDiagnostics,
  };
}

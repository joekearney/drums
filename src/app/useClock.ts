import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MidiClockIn,
  MidiClockOut,
  bpmToBeatDurationMs,
  clampBpm,
  type AudioOutputDeviceInfo,
  type BeatEvent,
  type BeatSnapshot,
  type ClickChannelAssignment,
  type ClickSubdivision,
  type ClockDiagnostics,
  type ClockMode,
  type ClockSource,
  type ClockState,
  type TimeSignature,
} from '../core/clock';
import type { MidiTransport } from '../core/midi';
import { usePlatform } from '../platform';

const PREFERRED_AUDIO_OUTPUT_PATTERN = /v51|roland/i;

export interface ClockControllerState extends ClockState {
  readonly isDesktop: boolean;
  readonly multiChannelAudio: boolean;
  readonly lastBeatEvent: BeatEvent | null;
  readonly audioOutputs: readonly AudioOutputDeviceInfo[];
  readonly sinkError: string | null;
  readonly clockError: string | null;
  readonly start: () => Promise<void>;
  readonly stop: () => void;
  readonly toggle: () => void;
  readonly setClockMode: (mode: ClockMode) => void;
  readonly setMidiOutputId: (outputId: string) => void;
  readonly setBpm: (bpm: number) => void;
  readonly nudgeBpm: (delta: number) => void;
  readonly setTimeSignature: (ts: TimeSignature) => void;
  readonly setSubdivision: (subdivision: ClickSubdivision) => void;
  readonly setAccentDownbeat: (enabled: boolean) => void;
  readonly setVolume: (volume: number) => void;
  readonly setMuted: (muted: boolean) => void;
  readonly setManualOffsetMs: (offsetMs: number) => void;
  readonly setSinkId: (sinkId: string) => Promise<void>;
  readonly setClickChannelAssignment: (
    deviceId: string,
    assignment: ClickChannelAssignment,
  ) => Promise<void>;
  readonly playTestTone: () => Promise<void>;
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
  readonly transport?: MidiTransport;
  readonly spacebarEnabled?: boolean;
}

export function useClock(options?: UseClockOptions): ClockControllerState {
  const platform = usePlatform();
  const spacebarEnabledRef = useRef(options?.spacebarEnabled ?? true);
  spacebarEnabledRef.current = options?.spacebarEnabled ?? true;

  const initialPrefs = useMemo(() => platform.settings.loadClockPreferences(), [platform.settings]);
  const [clockMode, setClockModeState] = useState<ClockMode>(initialPrefs.clockMode);
  const [midiOutputId, setMidiOutputIdState] = useState<string>(initialPrefs.midiOutputId);
  const [savedBpm, setSavedBpm] = useState<number>(initialPrefs.bpm);
  const [clickChannelMappings, setClickChannelMappings] = useState<
    Readonly<Record<string, ClickChannelAssignment>>
  >(initialPrefs.clickChannelMappings ?? {});

  const settingsRef = useRef({
    bpm: initialPrefs.bpm,
    timeSignature: initialPrefs.timeSignature,
    subdivision: initialPrefs.subdivision,
    accentDownbeat: initialPrefs.accentDownbeat,
    volume: initialPrefs.volume,
    muted: initialPrefs.muted,
    manualOffsetMs: initialPrefs.manualOffsetMs,
    sinkId: initialPrefs.sinkId,
    midiOutputId: initialPrefs.midiOutputId,
    clickChannelMappings: initialPrefs.clickChannelMappings ?? {},
  });

  const clockRef = useRef<ClockSource | null>(null);
  const transport = options?.transport;

  const [state, setState] = useState<ClockState>(() => ({
    mode: initialPrefs.clockMode,
    isRunning: false,
    bpm: initialPrefs.bpm,
    timeSignature: initialPrefs.timeSignature,
    subdivision: initialPrefs.subdivision,
    accentDownbeat: initialPrefs.accentDownbeat,
    volume: initialPrefs.volume,
    muted: initialPrefs.muted,
    manualOffsetMs: initialPrefs.manualOffsetMs,
    autoLatencyMs: 0,
    sinkId: initialPrefs.sinkId,
    supportsSetSinkId: platform.capabilities.supportsAudioOutputSelection,
    midiOutputId: initialPrefs.midiOutputId,
    resolvedMidiOutputName: null,
    externalSyncStatus: 'idle',
    detectedBpm: null,
    currentBar: 1,
    currentBeatInBar: 1,
  }));
  const [lastBeatEvent, setLastBeatEvent] = useState<BeatEvent | null>(null);
  const [audioOutputs, setAudioOutputs] = useState<readonly AudioOutputDeviceInfo[]>([]);
  const [sinkError, setSinkError] = useState<string | null>(null);
  const [clockError, setClockError] = useState<string | null>(null);

  useEffect(() => {
    const s = settingsRef.current;
    let clock: ClockSource;
    if (clockMode === 'midi-clock-out' && transport) {
      clock = new MidiClockOut({
        transport,
        midiOutputId: s.midiOutputId,
        bpm: s.bpm,
        timeSignature: s.timeSignature,
        subdivision: s.subdivision,
        accentDownbeat: s.accentDownbeat,
        volume: s.volume,
        muted: s.muted,
        manualOffsetMs: s.manualOffsetMs,
      });
    } else if (clockMode === 'midi-clock-in' && transport) {
      clock = new MidiClockIn({
        transport,
        bpm: s.bpm,
        timeSignature: s.timeSignature,
        subdivision: s.subdivision,
        accentDownbeat: s.accentDownbeat,
        volume: s.volume,
        muted: s.muted,
        manualOffsetMs: s.manualOffsetMs,
      });
    } else {
      clock = platform.createAudioClock({
        bpm: s.bpm,
        timeSignature: s.timeSignature,
        subdivision: s.subdivision,
        accentDownbeat: s.accentDownbeat,
        volume: s.volume,
        muted: s.muted,
        manualOffsetMs: s.manualOffsetMs,
        sinkId: s.sinkId,
        clickChannelMappings: s.clickChannelMappings,
      });
    }

    clockRef.current = clock;
    setState(clock.getState());
    setLastBeatEvent(null);
    setClockError(null);
    setSinkError(null);

    const unsubState = clock.onStateChange(() => {
      setState(clock.getState());
    });
    const unsubBeat = clock.onBeat((event) => {
      setLastBeatEvent(event);
    });

    return () => {
      unsubState();
      unsubBeat();
      clock.dispose?.();
      if (clockRef.current === clock) {
        clockRef.current = null;
      }
    };
  }, [clockMode, platform, transport]);

  useEffect(() => {
    const hasMappings = Object.keys(clickChannelMappings).length > 0;
    platform.settings.saveClockPreferences({
      schemaVersion: 1,
      clockMode,
      midiOutputId,
      bpm: savedBpm,
      timeSignature: state.timeSignature,
      subdivision: state.subdivision,
      accentDownbeat: state.accentDownbeat,
      volume: state.volume,
      muted: state.muted,
      manualOffsetMs: state.manualOffsetMs,
      sinkId: state.sinkId,
      ...(hasMappings ? { clickChannelMappings } : {}),
    });
  }, [
    platform.settings,
    clockMode,
    midiOutputId,
    savedBpm,
    state.timeSignature,
    state.subdivision,
    state.accentDownbeat,
    state.volume,
    state.muted,
    state.manualOffsetMs,
    state.sinkId,
    clickChannelMappings,
  ]);

  const refreshAudioOutputs = useCallback(async () => {
    const outputs = await platform.audioOutputs.listOutputs();
    setAudioOutputs(outputs);
  }, [platform.audioOutputs]);

  useEffect(() => {
    void refreshAudioOutputs();
    return platform.audioOutputs.subscribeDeviceChange(() => {
      void refreshAudioOutputs();
    });
  }, [platform.audioOutputs, refreshAudioOutputs]);

  const start = useCallback(async () => {
    const clock = clockRef.current;
    if (!clock) return;
    setClockError(null);
    try {
      await clock.start();
    } catch (err) {
      setClockError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const stop = useCallback(() => {
    setClockError(null);
    clockRef.current?.stop();
    setLastBeatEvent(null);
  }, []);

  const toggle = useCallback(() => {
    const clock = clockRef.current;
    if (!clock) return;
    const current = clock.getState();
    if (current.isRunning) {
      setClockError(null);
      clock.stop();
      setLastBeatEvent(null);
      return;
    }
    if (current.mode === 'midi-clock-in') {
      // External master owns start via MIDI 0xFA.
      return;
    }
    setClockError(null);
    void Promise.resolve()
      .then(() => clock.start())
      .catch((err: unknown) => {
        setClockError(err instanceof Error ? err.message : String(err));
      });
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

  const setClockMode = useCallback((mode: ClockMode) => {
    setClockError(null);
    setClockModeState(mode);
  }, []);

  const setMidiOutputId = useCallback((outputId: string) => {
    settingsRef.current.midiOutputId = outputId;
    setMidiOutputIdState(outputId);
    setClockError(null);
    const clock = clockRef.current;
    if (clock instanceof MidiClockOut) {
      clock.setMidiOutputId(outputId);
    }
  }, []);

  const setBpm = useCallback(
    (bpm: number) => {
      const clamped = clampBpm(bpm);
      if (clockMode !== 'midi-clock-in') {
        settingsRef.current.bpm = clamped;
        setSavedBpm(clamped);
      }
      clockRef.current?.setBpm(clamped);
    },
    [clockMode],
  );

  const nudgeBpm = useCallback(
    (delta: number) => {
      const clock = clockRef.current;
      if (!clock || clockMode === 'midi-clock-in') return;
      const clamped = clampBpm(clock.getState().bpm + delta);
      settingsRef.current.bpm = clamped;
      setSavedBpm(clamped);
      clock.setBpm(clamped);
    },
    [clockMode],
  );

  const setTimeSignature = useCallback((ts: TimeSignature) => {
    settingsRef.current.timeSignature = ts;
    clockRef.current?.setTimeSignature(ts);
  }, []);

  const setSubdivision = useCallback((subdivision: ClickSubdivision) => {
    settingsRef.current.subdivision = subdivision;
    clockRef.current?.setSubdivision(subdivision);
  }, []);

  const setAccentDownbeat = useCallback((enabled: boolean) => {
    settingsRef.current.accentDownbeat = enabled;
    clockRef.current?.setAccentDownbeat(enabled);
  }, []);

  const setVolume = useCallback((volume: number) => {
    const clamped = Math.max(0, Math.min(1, volume));
    settingsRef.current.volume = clamped;
    clockRef.current?.setVolume(clamped);
  }, []);

  const setMuted = useCallback((muted: boolean) => {
    settingsRef.current.muted = muted;
    clockRef.current?.setMuted(muted);
  }, []);

  const setManualOffsetMs = useCallback((offsetMs: number) => {
    const clamped = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    settingsRef.current.manualOffsetMs = clamped;
    clockRef.current?.setManualOffsetMs(clamped);
  }, []);

  const setSinkId = useCallback(async (sinkId: string) => {
    settingsRef.current.sinkId = sinkId;
    const clock = clockRef.current;
    if (!clock?.setSinkId) {
      return;
    }
    setSinkError(null);
    try {
      await clock.setSinkId(sinkId);
    } catch (err) {
      setSinkError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const setClickChannelAssignment = useCallback(
    async (deviceId: string, assignment: ClickChannelAssignment) => {
      const key = deviceId === '' ? 'default' : deviceId;
      const nextMappings = { ...settingsRef.current.clickChannelMappings, [key]: assignment };
      settingsRef.current.clickChannelMappings = nextMappings;
      setClickChannelMappings(nextMappings);
      const clock = clockRef.current;
      if (!clock?.setClickChannelAssignment) {
        return;
      }
      setSinkError(null);
      try {
        await clock.setClickChannelAssignment(deviceId, assignment);
      } catch (err) {
        setSinkError(err instanceof Error ? err.message : String(err));
      }
    },
    [],
  );

  const playTestTone = useCallback(async () => {
    const clock = clockRef.current;
    if (!clock?.playTestTone) {
      return;
    }
    setSinkError(null);
    try {
      await clock.playTestTone();
    } catch (err) {
      setSinkError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const getBeatAtTimestamp = useCallback((tsMs: number): BeatSnapshot => {
    const clock = clockRef.current;
    if (!clock) {
      const s = settingsRef.current;
      return {
        isRunning: false,
        beatPosition: 0,
        barIndex: 0,
        beatInBar: 1,
        bpm: s.bpm,
        beatDurationMs: bpmToBeatDurationMs(s.bpm),
        timeSignature: s.timeSignature,
      };
    }
    return clock.getBeatAtTimestamp(tsMs);
  }, []);

  const getDiagnostics = useCallback((): ClockDiagnostics => {
    const clock = clockRef.current;
    if (clock?.getDiagnostics) {
      return clock.getDiagnostics();
    }
    return {
      mode: clockMode,
      contextState: 'uninitialized',
      sampleRate: null,
      currentTimeSec: null,
      baseLatencyMs: null,
      outputLatencyMs: null,
      autoLatencyMs: 0,
      manualOffsetMs: settingsRef.current.manualOffsetMs,
      sinkId: settingsRef.current.sinkId,
      midiOutputId: midiOutputId || null,
      resolvedMidiOutputName: null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      perfNowMs: typeof performance !== 'undefined' ? Math.round(performance.now() * 100) / 100 : 0,
      outputTimestampContextTimeSec: null,
      outputTimestampPerfTimeMs: null,
      timelineStartPerfMs: null,
      startAudioTimeSec: null,
      startAnchorDriftMs: null,
    };
  }, [clockMode, midiOutputId]);

  return {
    ...state,
    isDesktop: platform.capabilities.kind === 'desktop',
    multiChannelAudio: platform.capabilities.multiChannelAudio,
    lastBeatEvent,
    audioOutputs,
    sinkError,
    clockError,
    start,
    stop,
    toggle,
    setClockMode,
    setMidiOutputId,
    setBpm,
    nudgeBpm,
    setTimeSignature,
    setSubdivision,
    setAccentDownbeat,
    setVolume,
    setMuted,
    setManualOffsetMs,
    setSinkId,
    setClickChannelAssignment,
    playTestTone,
    refreshAudioOutputs,
    getBeatAtTimestamp,
    getDiagnostics,
  };
}

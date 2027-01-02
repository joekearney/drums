import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BeatMapTimeline,
  MidiClockIn,
  MidiClockOut,
  bpmToBeatDurationMs,
  clampBpm,
  clampPlaybackRate,
  type AudioOutputDeviceInfo,
  type AudioTestToneBus,
  type BackingTrackClock,
  type BackingTrackLoopRange,
  type BackingTrackStemMix,
  type BeatEvent,
  type BeatMapV1,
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

export interface ActiveBackingTrack {
  readonly trackId: string;
  readonly trackTitle: string;
  readonly trackArtist?: string;
  readonly beatMap: BeatMapV1;
  readonly contentHash?: string;
  readonly originalPath?: string | null;
  readonly noDrumsPath?: string | null;
  readonly drumsPath?: string | null;
  readonly buffers?: {
    readonly original?: AudioBuffer | null;
    readonly noDrums?: AudioBuffer | null;
    readonly drums?: AudioBuffer | null;
  };
}

export interface BackingLoadProgressState {
  readonly isLoading: boolean;
  readonly phase: string;
  readonly progress01: number;
  readonly etaSec: number | null;
  readonly secondaryLoading: boolean;
}

interface BackingClockAdapter extends BackingTrackClock {
  loadTrack?: (req: {
    readonly beatMap: BeatMapV1;
    readonly originalPath?: string | null;
    readonly noDrumsPath?: string | null;
    readonly drumsPath?: string | null;
    readonly playbackRate?: number;
    readonly stemMix?: Partial<BackingTrackStemMix>;
    readonly startTrackSec?: number;
  }) => Promise<void>;
  loadBeatMap?: (beatMap: BeatMapV1, buffers?: ActiveBackingTrack['buffers']) => void;
  updateBeatMap?: (beatMap: BeatMapV1) => Promise<void> | void;
  unload?: () => void;
  onLoadProgress?: (
    listener: (progress: {
      readonly phase: string;
      readonly progress01: number;
      readonly etaSec: number | null;
      readonly readyToPlay: boolean;
      readonly secondaryLoading: boolean;
    }) => void,
  ) => () => void;
}

const DEFAULT_STEM_MIX: BackingTrackStemMix = {
  original: 0,
  noDrums: 1,
  drums: 0,
  click: 0.8,
};

export interface ClockControllerState extends ClockState {
  readonly isDesktop: boolean;
  readonly multiChannelAudio: boolean;
  readonly supportsBackingTrack: boolean;
  readonly activeTrack: ActiveBackingTrack | null;
  readonly backingLoadProgress: BackingLoadProgressState | null;
  readonly backingTimeline: BeatMapTimeline | null;
  readonly trackTimeSec: number;
  readonly playbackRate: number;
  readonly loopRange: BackingTrackLoopRange | null;
  readonly stemMix: BackingTrackStemMix;
  readonly muteInFlaggedSilence: boolean;
  readonly countInBars: 0 | 1 | 2;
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
  readonly setBackingChannelAssignment: (
    deviceId: string,
    assignment: ClickChannelAssignment,
  ) => Promise<void>;
  readonly playTestTone: (bus?: AudioTestToneBus) => Promise<void>;
  readonly refreshAudioOutputs: () => Promise<void>;
  readonly loadBackingTrack: (track: ActiveBackingTrack) => Promise<void>;
  readonly updateActiveTrackBeatMap: (beatMap: BeatMapV1) => Promise<void>;
  readonly unloadBackingTrack: () => void;
  readonly seek: (trackTimeSec: number) => void;
  readonly setPlaybackRate: (rate: number) => void;
  readonly setLoop: (loop: BackingTrackLoopRange | null) => void;
  readonly setStemMix: (mix: Partial<BackingTrackStemMix>) => void;
  readonly setMuteInFlaggedSilence: (enabled: boolean) => void;
  readonly setCountInBars: (bars: 0 | 1 | 2) => void;
  readonly getPerfTimeForBeat: (beatPosition: number) => number | null;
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
  const initialPersistedMode: ClockMode =
    initialPrefs.clockMode === 'backing-track' ? 'web-audio' : initialPrefs.clockMode;
  const [clockMode, setClockModeState] = useState<ClockMode>(initialPersistedMode);
  const [persistedClockMode, setPersistedClockMode] = useState<ClockMode>(initialPersistedMode);
  const [midiOutputId, setMidiOutputIdState] = useState<string>(initialPrefs.midiOutputId);
  const [savedBpm, setSavedBpm] = useState<number>(initialPrefs.bpm);
  const [clickChannelMappings, setClickChannelMappings] = useState<
    Readonly<Record<string, ClickChannelAssignment>>
  >(initialPrefs.clickChannelMappings ?? {});
  const [backingChannelMappings, setBackingChannelMappings] = useState<
    Readonly<Record<string, ClickChannelAssignment>>
  >(initialPrefs.backingChannelMappings ?? {});

  const [activeTrack, setActiveTrack] = useState<ActiveBackingTrack | null>(null);
  const [backingLoadProgress, setBackingLoadProgress] = useState<BackingLoadProgressState | null>(
    null,
  );
  const [playbackRate, setPlaybackRateState] = useState<number>(1);
  const [trackTimeSec, setTrackTimeSec] = useState<number>(0);
  const [loopRange, setLoopRangeState] = useState<BackingTrackLoopRange | null>(null);
  const [stemMix, setStemMixState] = useState<BackingTrackStemMix>(DEFAULT_STEM_MIX);
  const [muteInFlaggedSilence, setMuteInFlaggedSilenceState] = useState<boolean>(true);
  const [countInBars, setCountInBarsState] = useState<0 | 1 | 2>(1);
  const activeTrackRef = useRef<ActiveBackingTrack | null>(null);
  activeTrackRef.current = activeTrack;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const stemMixRef = useRef(stemMix);
  stemMixRef.current = stemMix;
  const muteSilenceRef = useRef(muteInFlaggedSilence);
  muteSilenceRef.current = muteInFlaggedSilence;
  const countInBarsRef = useRef<0 | 1 | 2>(countInBars);
  countInBarsRef.current = countInBars;
  const prevNonBackingModeRef = useRef<ClockMode>(initialPersistedMode);

  const backingTimeline = useMemo(() => {
    if (!activeTrack) return null;
    return new BeatMapTimeline(activeTrack.beatMap, playbackRate);
  }, [activeTrack, playbackRate]);
  const backingTimelineRef = useRef<BeatMapTimeline | null>(null);
  backingTimelineRef.current = backingTimeline;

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
    backingChannelMappings: initialPrefs.backingChannelMappings ?? {},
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
    if (clockMode === 'backing-track' && platform.createBackingTrackClock) {
      const backing = platform.createBackingTrackClock({
        bpm: s.bpm,
        timeSignature: s.timeSignature,
        subdivision: s.subdivision,
        accentDownbeat: false,
        volume: s.volume,
        muted: s.muted,
        manualOffsetMs: s.manualOffsetMs,
        sinkId: s.sinkId,
        clickChannelMappings: s.clickChannelMappings,
        backingChannelMappings: s.backingChannelMappings,
      }) as BackingClockAdapter;
      backing.setPlaybackRate(playbackRateRef.current);
      backing.setStemMix(stemMixRef.current);
      backing.setMuteInFlaggedSilence?.(muteSilenceRef.current);
      backing.setCountInBars?.(countInBarsRef.current);
      let unsubLoadProgress: (() => void) | null = null;
      if (backing.onLoadProgress) {
        unsubLoadProgress = backing.onLoadProgress((p) => {
          setBackingLoadProgress({
            isLoading: !p.readyToPlay,
            phase: p.phase,
            progress01: p.progress01,
            etaSec: p.etaSec,
            secondaryLoading: p.secondaryLoading,
          });
        });
      }
      const track = activeTrackRef.current;
      if (track) {
        if (backing.loadTrack) {
          setBackingLoadProgress({
            isLoading: true,
            phase: 'Loading audio…',
            progress01: 0,
            etaSec: null,
            secondaryLoading: false,
          });
          void backing
            .loadTrack({
              beatMap: track.beatMap,
              originalPath: track.originalPath,
              noDrumsPath: track.noDrumsPath,
              drumsPath: track.drumsPath,
              playbackRate: playbackRateRef.current,
              stemMix: stemMixRef.current,
            })
            .then(() => {
              setBackingLoadProgress((prev) =>
                prev ? { ...prev, isLoading: false, progress01: 1, etaSec: null } : null,
              );
            })
            .catch((err) => {
              setBackingLoadProgress(null);
              setClockError(err instanceof Error ? err.message : String(err));
            });
        } else if (backing.loadBeatMap) {
          backing.loadBeatMap(track.beatMap, track.buffers);
          setBackingLoadProgress(null);
        }
      }
      clock = backing;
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
        unsubLoadProgress?.();
        unsubState();
        unsubBeat();
        clock.dispose?.();
        if (clockRef.current === clock) {
          clockRef.current = null;
        }
      };
    } else if (clockMode === 'midi-clock-out' && transport) {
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
        backingChannelMappings: s.backingChannelMappings,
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
    const hasBackingMappings = Object.keys(backingChannelMappings).length > 0;
    platform.settings.saveClockPreferences({
      schemaVersion: 1,
      clockMode: persistedClockMode,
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
      ...(hasBackingMappings ? { backingChannelMappings } : {}),
    });
  }, [
    platform.settings,
    persistedClockMode,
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
    backingChannelMappings,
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

  useEffect(() => {
    if (clockMode !== 'backing-track' || !state.isRunning) {
      return;
    }
    const id = setInterval(() => {
      const c = clockRef.current as BackingClockAdapter | null;
      if (c && typeof c.getTrackTimeSec === 'function') {
        setTrackTimeSec(c.getTrackTimeSec());
      }
    }, 100);
    return () => clearInterval(id);
  }, [clockMode, state.isRunning]);

  const setClockMode = useCallback((mode: ClockMode) => {
    setClockError(null);
    if (mode !== 'backing-track') {
      prevNonBackingModeRef.current = mode;
      setPersistedClockMode(mode);
    }
    setClockModeState(mode);
  }, []);

  const loadBackingTrack = useCallback(
    async (track: ActiveBackingTrack) => {
      setClockError(null);
      const nextMix: BackingTrackStemMix = {
        original: track.noDrumsPath || track.buffers?.noDrums ? 0 : 1,
        noDrums: track.noDrumsPath || track.buffers?.noDrums ? 1 : 0,
        drums: 0,
        click: track.beatMap.solverKnobs.defaultClickStyle.volume ?? 0.8,
      };
      activeTrackRef.current = track;
      stemMixRef.current = nextMix;
      muteSilenceRef.current = track.beatMap.solverKnobs.defaultClickStyle.muteInFlaggedSilence;
      countInBarsRef.current = track.beatMap.solverKnobs.defaultClickStyle.countInBars;
      setActiveTrack(track);
      setStemMixState(nextMix);
      setMuteInFlaggedSilenceState(muteSilenceRef.current);
      setCountInBarsState(countInBarsRef.current);
      setLoopRangeState(null);
      setTrackTimeSec(0);

      if (clockMode !== 'backing-track') {
        prevNonBackingModeRef.current = clockMode;
        setClockModeState('backing-track');
        return;
      }

      const c = clockRef.current as BackingClockAdapter | null;
      if (!c) return;
      c.setPlaybackRate(playbackRateRef.current);
      c.setStemMix(nextMix);
      c.setMuteInFlaggedSilence?.(muteSilenceRef.current);
      c.setCountInBars?.(countInBarsRef.current);
      c.setAccentDownbeat(track.beatMap.solverKnobs.defaultClickStyle.accentDownbeat);
      if (c.loadTrack) {
        setBackingLoadProgress({
          isLoading: true,
          phase: 'Loading audio…',
          progress01: 0,
          etaSec: null,
          secondaryLoading: false,
        });
        try {
          await c.loadTrack({
            beatMap: track.beatMap,
            originalPath: track.originalPath,
            noDrumsPath: track.noDrumsPath,
            drumsPath: track.drumsPath,
            playbackRate: playbackRateRef.current,
            stemMix: nextMix,
          });
          setBackingLoadProgress((prev) =>
            prev ? { ...prev, isLoading: false, progress01: 1, etaSec: null } : null,
          );
        } catch (err) {
          setBackingLoadProgress(null);
          setClockError(err instanceof Error ? err.message : String(err));
        }
      } else if (c.loadBeatMap) {
        c.loadBeatMap(track.beatMap, track.buffers);
        setBackingLoadProgress(null);
      }
    },
    [clockMode],
  );

  const updateActiveTrackBeatMap = useCallback(async (beatMap: BeatMapV1) => {
    const prev = activeTrackRef.current;
    if (prev && prev.trackId === beatMap.trackId) {
      const next: ActiveBackingTrack = { ...prev, beatMap };
      activeTrackRef.current = next;
      setActiveTrack(next);
    }
    const c = clockRef.current as BackingClockAdapter | null;
    if (c?.updateBeatMap) {
      await c.updateBeatMap(beatMap);
    }
  }, []);

  const unloadBackingTrack = useCallback(() => {
    const c = clockRef.current as BackingClockAdapter | null;
    if (c?.unload) {
      c.unload();
    } else {
      c?.stop();
    }
    activeTrackRef.current = null;
    setActiveTrack(null);
    setBackingLoadProgress(null);
    setLoopRangeState(null);
    setTrackTimeSec(0);
    setClockModeState(prevNonBackingModeRef.current);
  }, []);

  const seek = useCallback((sec: number) => {
    setTrackTimeSec(sec);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c && typeof c.seek === 'function') {
      c.seek(sec);
    }
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    const clamped = clampPlaybackRate(rate);
    playbackRateRef.current = clamped;
    setPlaybackRateState(clamped);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c && typeof c.setPlaybackRate === 'function') {
      c.setPlaybackRate(clamped);
    }
  }, []);

  const setLoop = useCallback((loop: BackingTrackLoopRange | null) => {
    setLoopRangeState(loop);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c && typeof c.setLoop === 'function') {
      c.setLoop(loop);
    }
  }, []);

  const setStemMix = useCallback((mix: Partial<BackingTrackStemMix>) => {
    const next: BackingTrackStemMix = {
      original: mix.original ?? stemMixRef.current.original,
      noDrums: mix.noDrums ?? stemMixRef.current.noDrums,
      drums: mix.drums ?? stemMixRef.current.drums,
      click: mix.click ?? stemMixRef.current.click,
    };
    stemMixRef.current = next;
    setStemMixState(next);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c && typeof c.setStemMix === 'function') {
      c.setStemMix(next);
    }
  }, []);

  const setMuteInFlaggedSilence = useCallback((enabled: boolean) => {
    muteSilenceRef.current = enabled;
    setMuteInFlaggedSilenceState(enabled);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c?.setMuteInFlaggedSilence) {
      c.setMuteInFlaggedSilence(enabled);
    }
  }, []);

  const setCountInBars = useCallback((bars: 0 | 1 | 2) => {
    countInBarsRef.current = bars;
    setCountInBarsState(bars);
    const c = clockRef.current as BackingClockAdapter | null;
    if (c?.setCountInBars) {
      c.setCountInBars(bars);
    }
  }, []);

  const getPerfTimeForBeat = useCallback((beatPosition: number): number | null => {
    const tl = backingTimelineRef.current;
    const c = clockRef.current;
    if (!tl || !c) return null;
    const nowMs = performance.now();
    const snap = c.getBeatAtTimestamp(nowMs);
    if (!snap.isRunning) return null;
    return nowMs + (tl.getTimeMsForBeat(beatPosition) - tl.getTimeMsForBeat(snap.beatPosition));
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

  const setBackingChannelAssignment = useCallback(
    async (deviceId: string, assignment: ClickChannelAssignment) => {
      const key = deviceId === '' ? 'default' : deviceId;
      const nextMappings = { ...settingsRef.current.backingChannelMappings, [key]: assignment };
      settingsRef.current.backingChannelMappings = nextMappings;
      setBackingChannelMappings(nextMappings);
      const clock = clockRef.current;
      if (!clock?.setBackingChannelAssignment) {
        return;
      }
      setSinkError(null);
      try {
        await clock.setBackingChannelAssignment(deviceId, assignment);
      } catch (err) {
        setSinkError(err instanceof Error ? err.message : String(err));
      }
    },
    [],
  );

  const playTestTone = useCallback(async (bus: AudioTestToneBus = 'click') => {
    const clock = clockRef.current;
    if (!clock?.playTestTone) {
      return;
    }
    setSinkError(null);
    try {
      await clock.playTestTone(bus);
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
    supportsBackingTrack: platform.capabilities.supportsBackingTrack,
    activeTrack,
    backingLoadProgress,
    backingTimeline,
    trackTimeSec,
    playbackRate,
    loopRange,
    stemMix,
    muteInFlaggedSilence,
    countInBars,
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
    setBackingChannelAssignment,
    playTestTone,
    refreshAudioOutputs,
    loadBackingTrack,
    updateActiveTrackBeatMap,
    unloadBackingTrack,
    seek,
    setPlaybackRate,
    setLoop,
    setStemMix,
    setMuteInFlaggedSilence,
    setCountInBars,
    getPerfTimeForBeat,
    getBeatAtTimestamp,
    getDiagnostics,
  };
}

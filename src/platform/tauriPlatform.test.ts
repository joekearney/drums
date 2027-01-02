import { describe, expect, it, vi } from 'vitest';
import type { MidiEvent } from '../core/midi';
import type { TauriIpcChannel, TauriIpcClient } from './tauriIpc';
import {
  ClockBridge,
  TauriCoreAudioClock,
  TauriCoreMidiTransport,
  createTauriPlatform,
  type NativeClockIpcEvent,
  type NativeMidiIpcEvent,
} from './tauriPlatform';

function createMockIpc(handlers?: {
  invoke?: (cmd: string, args?: Record<string, unknown>) => unknown;
}) {
  const channels = new Map<string, TauriIpcChannel<unknown>>();
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

  const invokeImpl = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    if (args?.onEvent && typeof args.onEvent === 'object') {
      channels.set(cmd, args.onEvent as TauriIpcChannel<unknown>);
    }
    if (handlers?.invoke) {
      return (await handlers.invoke(cmd, args)) as T;
    }
    if (cmd === 'engine_ping') {
      return 1000 as T;
    }
    if (cmd === 'midi_connect') {
      return {
        inputs: [
          {
            id: '100',
            name: 'V51',
            manufacturer: 'Roland',
            state: 'connected',
            type: 'input',
          },
        ],
        outputs: [
          {
            id: '101',
            name: 'V51',
            manufacturer: 'Roland',
            state: 'connected',
            type: 'output',
          },
        ],
      } as T;
    }
    if (cmd === 'wake_lock_acquire') {
      return 42 as T;
    }
    if (cmd === 'audio_list_outputs') {
      return [] as T;
    }
    if (cmd === 'clock_start') {
      return {
        startEngineMs: 2000,
        sampleRate: 48000,
        hardwareLatencyMs: 6.4,
        routing: {
          requestedDeviceId: '',
          resolvedDeviceId: 'builtin',
          resolvedDeviceName: 'MacBook Pro Speakers',
          resolvedChannelCount: 2,
          requestedAssignment: { mode: 'stereo', left: 0, right: 1 },
          resolvedAssignment: { mode: 'stereo', left: 0, right: 1 },
          fallbackReason: null,
        },
      } as T;
    }
    return undefined as T;
  };

  const ipc: TauriIpcClient = {
    invoke: invokeImpl,
    createChannel: <T>(onMessage: (message: T) => void): TauriIpcChannel<T> => ({
      onmessage: onMessage,
    }),
    listen: vi.fn(async <T>(event: string, handler: (payload: T) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) ?? [];
        listeners.set(
          event,
          cur.filter((fn) => fn !== (handler as (payload: unknown) => void)),
        );
      };
    }),
  };

  return {
    ipc,
    calls,
    emitChannel<T>(cmd: string, message: T) {
      const ch = channels.get(cmd);
      if (!ch) throw new Error(`No channel registered for ${cmd}`);
      ch.onmessage(message);
    },
    emitEvent<T>(event: string, payload: T) {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    },
  };
}

describe('tauriPlatform (M1 mock IPC)', () => {
  it('cancels engine-to-perf offset identically in errorMs independent of IPC delay', async () => {
    const mock = createMockIpc();
    const bridge = new ClockBridge(5000); // Simulate huge 5 s clock offset

    const midi = new TauriCoreMidiTransport(mock.ipc, bridge);
    const clock = new TauriCoreAudioClock(mock.ipc, bridge, {
      bpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
    });

    const received: MidiEvent[] = [];
    midi.subscribeEvents((ev) => received.push(ev));
    await midi.connect();
    await clock.start();

    // Immediately running after await clock.start() with zero race before the Started event.
    const immediateSnap = clock.getBeatAtTimestamp(bridge.engineMsToPerfMs(2500));
    expect(immediateSnap.isRunning).toBe(true);
    expect(immediateSnap.beatPosition).toBeCloseTo(1.0, 6);

    // CoreAudio Beat 0 starts at engineMs = 2000.0 (confirmed by Started event)
    mock.emitChannel<NativeClockIpcEvent>('clock_subscribe', {
      kind: 'started',
      startEngineMs: 2000,
      bpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      sampleRate: 48000,
      hardwareLatencyMs: 6.4,
    });

    // CoreMIDI hit lands at Beat 1 + 12.5 ms (engineMs = 2512.5)
    mock.emitChannel<NativeMidiIpcEvent>('midi_connect', {
      kind: 'frame',
      portId: '100',
      portName: 'V51',
      timestampMs: 2512.5,
      data: [0x99, 38, 100],
    });

    expect(received).toHaveLength(1);
    const hit = received[0]!;
    expect(hit.type).toBe('note-hit');
    const snap = clock.getBeatAtTimestamp(hit.timestampMs);
    expect(snap.isRunning).toBe(true);
    // 1.0 beat + 12.5 ms / 500 ms = 1.025
    expect(snap.beatPosition).toBeCloseTo(1.025, 6);
    const errorMs = (snap.beatPosition - 1.0) * snap.beatDurationMs;
    expect(errorMs).toBeCloseTo(12.5, 4);

    clock.dispose();
    midi.disconnect();
  });

  it('filters MIDI inputs, forwards SysEx, converts send timestamps, and guards stale connects', async () => {
    let resolveFirst!: (val: unknown) => void;
    let firstConnect = true;
    const mock = createMockIpc({
      invoke: (cmd) => {
        if (cmd === 'midi_connect' && firstConnect) {
          firstConnect = false;
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return cmd === 'midi_connect' ? { inputs: [], outputs: [] } : undefined;
      },
    });
    const bridge = new ClockBridge(100);
    const midi = new TauriCoreMidiTransport(mock.ipc, bridge);

    const p1 = midi.connect();
    midi.disconnect();
    resolveFirst({
      inputs: [{ id: 'stale', name: 'Stale', manufacturer: '', state: 'connected', type: 'input' }],
      outputs: [],
    });
    await p1;
    expect(midi.getState()).toBe('idle');
    expect(midi.getInputs()).toHaveLength(0);

    await midi.connect();
    expect(midi.isSysexEnabled()).toBe(true);
    const events: MidiEvent[] = [];
    midi.subscribeEvents((ev) => events.push(ev));

    midi.setEnabledInputIds(new Set(['v51']));
    mock.emitChannel<NativeMidiIpcEvent>('midi_connect', {
      kind: 'frame',
      portId: 'other',
      portName: 'Other',
      timestampMs: 50,
      data: [0x99, 36, 90],
    });
    mock.emitChannel<NativeMidiIpcEvent>('midi_connect', {
      kind: 'frame',
      portId: 'v51',
      portName: 'V51',
      timestampMs: 60,
      data: [0xf0, 0x41, 0x10, 0x01, 0x06, 0x01, 0x12, 0xf7],
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('sysex');

    midi.send('v51-out', [0xfa], 1250);
    const sendCall = mock.calls.find((c) => c.cmd === 'midi_send');
    expect(sendCall?.args).toEqual({
      outputId: 'v51-out',
      bytes: [0xfa],
      timestampEngineMs: 1150,
    });
  });

  it('tracks live BPM segments, diagnostics, and wake lock idempotency', async () => {
    const mock = createMockIpc();
    const platform = await createTauriPlatform(mock.ipc);

    expect(platform.capabilities).toEqual({
      kind: 'desktop',
      supportsAudioOutputSelection: true,
      supportsWakeLock: true,
      multiChannelAudio: true,
      supportsBackingTrack: true,
      supportsLocalStemCache: true,
      supportsPlexCatalog: true,
    });

    const release = await platform.wakeLock.acquire();
    await release();
    await release();
    const releaseCalls = mock.calls.filter((c) => c.cmd === 'wake_lock_release');
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]?.args).toEqual({ token: 42 });

    const clock = platform.createAudioClock({ bpm: 120 });
    await clock.start();
    mock.emitChannel<NativeClockIpcEvent>('clock_subscribe', {
      kind: 'started',
      startEngineMs: 1000,
      bpm: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      sampleRate: 48000,
      hardwareLatencyMs: 5.2,
    });
    mock.emitChannel<NativeClockIpcEvent>('clock_subscribe', {
      kind: 'segmentAdded',
      segment: { startEngineMs: 2000, startBeat: 2, bpm: 60 },
      bpm: 60,
    });
    const pingOffset = clock.getDiagnostics?.().timelineStartPerfMs;
    expect(pingOffset).not.toBeNull();
    // 2000 ms after Beat 0 (1000 -> 2000 at 120 BPM = 2 beats, 2000 -> 3000 at 60 BPM = 1 beat -> beat 3.0)
    const snap = clock.getBeatAtTimestamp((pingOffset ?? 0) + 2000);
    expect(snap.beatPosition).toBeCloseTo(3.0, 5);
    expect(snap.bpm).toBe(60);
    await clock.setSinkId?.('scarlett-16i16');
    expect(clock.getDiagnostics?.().sinkId).toBe('scarlett-16i16');
    expect(clock.getDiagnostics?.().autoLatencyMs).toBeCloseTo(5.2, 1);

    clock.dispose?.();
  });

  it('enumerates multi-channel CoreAudio outputs, persists routing, handles fallback, and plays test tone', async () => {
    const mock = createMockIpc({
      invoke: (cmd, args) => {
        if (cmd === 'audio_list_outputs') {
          return [
            {
              deviceId: 'builtin',
              label: 'MacBook Pro Speakers',
              isDefault: true,
              channelCount: 2,
              channelNames: ['Left', 'Right'],
              sampleRate: 48000,
            },
            {
              deviceId: 'scarlett-16i16',
              label: 'Scarlett 16i16 4th Gen',
              isDefault: false,
              channelCount: 16,
              channelNames: Array.from({ length: 16 }, (_, i) => `Playback ${i + 1}`),
              sampleRate: 48000,
            },
          ];
        }
        if (cmd === 'audio_set_click_assignment') {
          return {
            requestedDeviceId: 'scarlett-16i16',
            resolvedDeviceId: 'scarlett-16i16',
            resolvedDeviceName: 'Scarlett 16i16 4th Gen',
            resolvedChannelCount: 16,
            requestedAssignment: args?.assignment,
            resolvedAssignment: args?.assignment,
            fallbackReason: null,
          };
        }
        if (cmd === 'audio_set_output_device') {
          return {
            requestedDeviceId: args?.deviceId ?? '',
            resolvedDeviceId: 'scarlett-16i16',
            resolvedDeviceName: 'Scarlett 16i16 4th Gen',
            resolvedChannelCount: 16,
            requestedAssignment: { mode: 'stereo', left: 2, right: 3 },
            resolvedAssignment: { mode: 'stereo', left: 2, right: 3 },
            fallbackReason: null,
          };
        }
        if (cmd === 'audio_get_routing') {
          return {
            requestedDeviceId: '',
            resolvedDeviceId: 'builtin',
            resolvedDeviceName: 'MacBook Pro Speakers',
            resolvedChannelCount: 2,
            requestedAssignment: { mode: 'stereo', left: 0, right: 1 },
            resolvedAssignment: { mode: 'stereo', left: 0, right: 1 },
            fallbackReason: null,
          };
        }
        if (cmd === 'audio_get_backing_routing') {
          return {
            requestedDeviceId: 'scarlett-16i16',
            resolvedDeviceId: 'scarlett-16i16',
            resolvedDeviceName: 'Scarlett 16i16 4th Gen',
            resolvedChannelCount: 16,
            requestedAssignment: { mode: 'stereo', left: 0, right: 1 },
            resolvedAssignment: { mode: 'stereo', left: 0, right: 1 },
            fallbackReason: null,
          };
        }
        if (cmd === 'audio_set_backing_assignment') {
          return {
            requestedDeviceId: 'scarlett-16i16',
            resolvedDeviceId: 'scarlett-16i16',
            resolvedDeviceName: 'Scarlett 16i16 4th Gen',
            resolvedChannelCount: 16,
            requestedAssignment: args?.assignment,
            resolvedAssignment: args?.assignment,
            fallbackReason: null,
          };
        }
        if (cmd === 'engine_ping') return 500;
        return undefined;
      },
    });

    const platform = await createTauriPlatform(mock.ipc);
    const outputs = await platform.audioOutputs.listOutputs();
    expect(outputs).toHaveLength(2);
    expect(outputs[1]?.channelCount).toBe(16);
    expect(outputs[1]?.channelNames?.[2]).toBe('Playback 3');

    const clock = platform.createAudioClock({
      sinkId: 'scarlett-16i16',
      clickChannelMappings: {
        'scarlett-16i16': { mode: 'stereo', left: 2, right: 3 },
      },
    });

    await clock.setClickChannelAssignment?.('scarlett-16i16', { mode: 'mono', channel: 2 });
    expect(clock.getState().resolvedClickChannelAssignment).toEqual({ mode: 'mono', channel: 2 });
    expect(clock.getState().resolvedAudioDeviceChannelCount).toBe(16);

    await clock.setBackingChannelAssignment?.('scarlett-16i16', {
      mode: 'stereo',
      left: 0,
      right: 1,
    });
    expect(clock.getState().resolvedBackingChannelAssignment).toEqual({
      mode: 'stereo',
      left: 0,
      right: 1,
    });

    await clock.playTestTone?.('backingTrack');
    const backingToneCall = mock.calls.find(
      (c) => c.cmd === 'audio_play_test_tone' && c.args?.bus === 'backingTrack',
    );
    expect(backingToneCall).toBeDefined();

    // Hotplug disconnect fallback event propagates to clock state.
    mock.emitChannel<NativeClockIpcEvent>('clock_subscribe', {
      kind: 'routingChanged',
      routing: {
        requestedDeviceId: 'scarlett-16i16',
        resolvedDeviceId: 'builtin',
        resolvedDeviceName: 'MacBook Pro Speakers',
        resolvedChannelCount: 2,
        requestedAssignment: { mode: 'mono', channel: 2 },
        resolvedAssignment: { mode: 'stereo', left: 0, right: 1 },
        fallbackReason: 'Saved audio device disconnected; falling back to MacBook Pro Speakers.',
      },
    });
    expect(clock.getState().audioRoutingFallbackReason).toContain('disconnected');
    expect(clock.getState().resolvedClickChannelAssignment).toEqual({
      mode: 'stereo',
      left: 0,
      right: 1,
    });

    await clock.playTestTone?.();
    expect(clock.getState().testTonePlaying).toBe(true);
    mock.emitChannel<NativeClockIpcEvent>('clock_subscribe', {
      kind: 'testToneState',
      playing: false,
    });
    expect(clock.getState().testTonePlaying).toBe(false);

    clock.dispose?.();
  });

  it('drives TauriBackingTrackClock IPC commands and ClockBridge timing alignment', async () => {
    const calls: string[] = [];
    const mock = createMockIpc({
      invoke: (cmd) => {
        calls.push(cmd);
        if (cmd === 'engine_ping') return 1000;
        if (cmd === 'backing_load') {
          return {
            durationSec: 4,
            beatCount: 4,
            hasOriginal: false,
            hasNoDrums: true,
            hasDrums: false,
          };
        }
        if (cmd === 'backing_start') {
          return {
            startEngineMs: 2000,
            startTrackSec: 0,
            playbackRate: 1.0,
            sampleRate: 48000,
            hardwareLatencyMs: 4.5,
          };
        }
        return undefined;
      },
    });

    const platform = await createTauriPlatform(mock.ipc);
    expect(platform.capabilities.supportsBackingTrack).toBe(true);
    expect(platform.capabilities.supportsLocalStemCache).toBe(true);
    const backing = platform.createBackingTrackClock?.();
    expect(backing).toBeDefined();
    expect(backing?.getState().mode).toBe('backing-track');
    expect(backing?.getState().accentDownbeat).toBe(false);

    const loadable = backing as unknown as {
      loadTrack: (req: { beatMap: unknown; noDrumsPath: string }) => Promise<void>;
    };
    await loadable.loadTrack({
      beatMap: {
        schemaVersion: 1,
        id: 'bm-tauri',
        trackId: 'trk-t',
        revision: 1,
        status: 'approved',
        durationSec: 4,
        globalOffsetMs: 0,
        extractionConfig: {
          tracker: 'beat-this-final0',
          solver: 'drift-guard-v1',
          inputSource: 'full_mix',
          resampler: 'soxr_hq',
        },
        solverKnobs: {
          modeOverride: 'auto',
          bpmHint: null,
          octaveMode: 'auto',
          meterOverride: 'auto',
          downbeatPhaseOffset: 0,
          stiffness: 140,
          defaultClickStyle: {
            accentDownbeat: false,
            countInBars: 1,
            muteInFlaggedSilence: true,
            volume: 0.8,
          },
        },
        gridInfo: {
          autoMode: 'constant-grid',
          chosenMode: 'constant-grid',
          snappedBpm: 120,
          snappedToInteger: true,
          medianBpm: 120,
          hcResMedMs: 2,
          hcResP95Ms: 5,
          driftBpmPerMin: 0,
        },
        downbeatInfo: {
          meter: 4,
          phase: 0,
          phaseMargin: 0.9,
          meterScores: { '4': 0.9 },
          ambiguousBars: [],
        },
        tempoCandidates: [],
        sectionSplits: [],
        timeSignatures: [{ startBeatIndex: 0, numerator: 4, denominator: 4 }],
        beats: [0.5, 1.0, 1.5, 2.0].map((t, i) => ({
          timeSec: t,
          confidence: 1,
          isDownbeat: i === 0,
          barIndex: 0,
          beatInBar: i,
        })),
        anchors: [],
        flaggedRegions: [],
        localBpmCurve1Hz: [120],
      },
      noDrumsPath: '/tmp/no_drums.flac',
    });
    await backing?.start();
    backing?.setPlaybackRate(0.75);
    backing?.setStemMix({ noDrums: 0.9, click: 0.6 });
    backing?.setAccentDownbeat(true);
    backing?.stop();
    backing?.dispose?.();

    expect(calls).toContain('backing_load');
    expect(calls).toContain('backing_start');
    expect(calls).toContain('backing_set_rate');
    expect(calls).toContain('backing_set_stem_mix');
    expect(calls).toContain('backing_set_click_style');
    expect(calls).toContain('backing_stop');
  });

  it('wires TauriLocalTrackLibrary commands, job subscriptions, and Int8 peaks decoding', async () => {
    const sampleBeatMap = {
      schemaVersion: 1,
      id: 'bm-lib-1',
      trackId: 'trk-0123456789abcdef',
      revision: 1,
      status: 'draft',
      durationSec: 4,
      globalOffsetMs: 0,
      extractionConfig: {
        tracker: 'beat-this-final0',
        solver: 'drift-guard-v1',
        inputSource: 'full_mix',
        resampler: 'soxr_hq',
      },
      solverKnobs: {
        modeOverride: 'auto',
        bpmHint: null,
        octaveMode: 'auto',
        meterOverride: 'auto',
        downbeatPhaseOffset: 0,
        stiffness: 140,
        defaultClickStyle: {
          accentDownbeat: false,
          countInBars: 1,
          muteInFlaggedSilence: true,
          volume: 0.8,
        },
      },
      gridInfo: {
        autoMode: 'constant-grid',
        chosenMode: 'constant-grid',
        snappedBpm: 120,
        snappedToInteger: true,
        medianBpm: 120,
        hcResMedMs: 2,
        hcResP95Ms: 5,
        driftBpmPerMin: 0,
      },
      downbeatInfo: {
        meter: 4,
        phase: 0,
        phaseMargin: 0.9,
        meterScores: { '4': 0.9 },
        ambiguousBars: [],
      },
      tempoCandidates: [],
      sectionSplits: [],
      timeSignatures: [{ startBeatIndex: 0, numerator: 4, denominator: 4 }],
      beats: [0.5, 1.0, 1.5, 2.0].map((t, i) => ({
        timeSec: t,
        confidence: 1,
        isDownbeat: i === 0,
        barIndex: 0,
        beatInBar: i,
      })),
      anchors: [],
      flaggedRegions: [],
      localBpmCurve1Hz: [120],
    };

    const mock = createMockIpc({
      invoke: (cmd, args) => {
        if (cmd === 'engine_ping') return 1000;
        if (cmd === 'library_list_tracks') {
          return [
            {
              trackId: 'trk-0123456789abcdef',
              title: 'Home at Last',
              durationSec: 334,
              activeBeatMapRevision: 1,
              activeBeatMapStatus: 'draft',
              medianBpm: 127.6,
              bpmMin: 127,
              bpmMax: 128,
              chosenMode: 'adaptive-tempo',
              flagCount: 3,
              hasNoDrumsStem: true,
              hasDrumsStem: true,
              hasSourceAudio: true,
              stemTier: 'preview',
              stemSeparator: 'demucs-mlx-htdemucs',
            },
          ];
        }
        if (cmd === 'library_pick_local_file') return '/Music/Home.flac';
        if (cmd === 'library_import_local_file') {
          return {
            schemaVersion: 1,
            trackId: 'trk-0123456789abcdef',
            title: 'Home at Last',
            durationSec: 334,
            sourceHash: '0123456789abcdef',
            activeBeatMapRevision: 1,
            activeBeatMapStatus: 'draft',
          };
        }
        if (cmd === 'library_get_beatmap') return sampleBeatMap;
        if (cmd === 'library_save_beatmap') {
          return { ...(args?.beatMap as object), revision: 2, status: 'approved' };
        }
        if (cmd === 'library_resolve_beatmap') return sampleBeatMap;
        if (cmd === 'library_start_separation') return 'job-sep-1';
        if (cmd === 'library_export_v51_wav')
          return ['/tmp/Home_at_La.wav', '/tmp/Home_at_La_Click.wav'];
        if (cmd === 'library_get_local_stem_paths') {
          return {
            sourcePath: '/Music/Home.flac',
            noDrumsPath: '/cache/no_drums.flac',
            drumsPath: null,
          };
        }
        if (cmd === 'library_read_peaks') return [12, 244, 60, 196];
        return undefined;
      },
    });

    const platform = await createTauriPlatform(mock.ipc);
    expect(platform.trackLibrary.supportsLocalExtraction).toBe(true);

    const tracks = await platform.trackLibrary.listTracks();
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.title).toBe('Home at Last');

    const imported = await platform.trackLibrary.pickAndImportLocalFile();
    expect(imported?.trackId).toBe('trk-0123456789abcdef');

    const bm = await platform.trackLibrary.getBeatMap('trk-0123456789abcdef');
    expect(bm?.id).toBe('bm-lib-1');
    const saved = await platform.trackLibrary.saveBeatMap({ ...bm!, status: 'approved' });
    expect(saved.revision).toBe(2);
    expect(saved.status).toBe('approved');

    const jobId = await platform.trackLibrary.startStemSeparation(
      'trk-0123456789abcdef',
      'preview',
    );
    expect(jobId).toBe('job-sep-1');
    const hqJobId = await platform.trackLibrary.startStemSeparation(
      'trk-0123456789abcdef',
      'quality',
    );
    expect(hqJobId).toBe('job-sep-1');

    const exported = await platform.trackLibrary.exportV51Wav('trk-0123456789abcdef', {
      accentDownbeat: false,
    });
    expect(exported).toHaveLength(2);

    const peaks = await platform.trackLibrary.readPeaks('trk-0123456789abcdef');
    expect(Array.from(peaks ?? [])).toEqual([12, -12, 60, -60]);

    const seenJobs: string[] = [];
    const unsub = platform.trackLibrary.subscribeJobs((ev) => seenJobs.push(ev.message));
    await Promise.resolve();
    mock.emitEvent('track-extraction-job', {
      jobId: 'job-sep-1',
      trackId: 'trk-0123456789abcdef',
      stage: 'separate-stems',
      status: 'running',
      progress01: 0.64,
      message: 'Separating…',
    });
    expect(seenJobs).toEqual(['Separating…']);
    unsub();

    await platform.trackLibrary.clearCachedSource?.('trk-0123456789abcdef');
    expect(
      mock.calls.some(
        (c) =>
          c.cmd === 'library_clear_cached_source' && c.args?.trackId === 'trk-0123456789abcdef',
      ),
    ).toBe(true);

    await platform.trackLibrary.revealSourceInFinder?.('trk-0123456789abcdef');
    expect(
      mock.calls.some(
        (c) =>
          c.cmd === 'library_reveal_source_in_finder' && c.args?.trackId === 'trk-0123456789abcdef',
      ),
    ).toBe(true);
  });

  it('delegates PlexCatalogService calls to plex_* IPC commands', async () => {
    const mock = createMockIpc({
      invoke: (cmd) => {
        if (cmd === 'plex_get_connection_state') {
          return {
            authStatus: 'signed-in',
            accountName: 'joe',
            selectedServerId: 'srv-1',
            selectedServerName: 'Home',
            selectedLibraryId: '10',
            customServerUrl: 'http://100.87.53.20:32400',
            activeBaseUrl: 'http://100.87.53.20:32400',
            connectionKind: 'custom',
            allowRelay: false,
            relayApprovalRequired: false,
            lastError: null,
          };
        }
        if (cmd === 'plex_auth_start') {
          return {
            pinId: 123,
            code: 'ABCD',
            authUrl: 'https://app.plex.tv/auth#?code=ABCD',
          };
        }
        if (cmd === 'plex_list_servers') {
          return [
            {
              clientIdentifier: 'srv-1',
              name: 'Home',
              owned: true,
              hasDirectConnection: true,
              hasRelayConnection: false,
            },
          ];
        }
        if (cmd === 'plex_list_music_libraries') {
          return [{ sectionId: '10', title: 'Music' }];
        }
        if (cmd === 'plex_search') {
          return {
            artists: [{ ratingKey: '1', title: 'Miles Davis' }],
            albums: [],
            tracks: [],
          };
        }
        if (cmd === 'plex_list_artists') {
          return {
            items: [{ ratingKey: '1', title: 'Miles Davis' }],
            totalSize: 1,
            offset: 0,
          };
        }
        if (cmd === 'plex_list_artist_albums') {
          return [
            { ratingKey: '2', title: 'Kind of Blue', artistTitle: 'Miles Davis', year: 1959 },
          ];
        }
        if (cmd === 'plex_list_album_tracks') {
          return [];
        }
        if (cmd === 'plex_import_track') {
          return {
            schemaVersion: 1,
            trackId: 'trk-0123456789abcdef',
            title: 'So What',
            durationSec: 562,
            sourceHash: '0123456789abcdef',
            activeBeatMapRevision: 1,
            activeBeatMapStatus: 'draft',
          };
        }
        if (cmd === 'plex_get_thumb_data_url') {
          return 'data:image/jpeg;base64,abcd';
        }
        if (cmd === 'plex_open_album_web') {
          return 'https://app.plex.tv/desktop/#!/server/srv-1/details?key=%2Flibrary%2Fmetadata%2F777';
        }
        return undefined;
      },
    });

    const platform = await createTauriPlatform(mock.ipc);
    expect(platform.plexCatalog.supported).toBe(true);

    const state = await platform.plexCatalog.getConnectionState();
    expect(state.connectionKind).toBe('custom');
    const pin = await platform.plexCatalog.startPinAuth();
    expect(pin.pinId).toBe(123);
    await platform.plexCatalog.pollPinAuth(123);
    await platform.plexCatalog.setCustomServerUrl('http://100.87.53.20:32400');
    await platform.plexCatalog.setAllowRelay(true);
    await platform.plexCatalog.selectServer('srv-1');
    await platform.plexCatalog.selectLibrary('10');

    const servers = await platform.plexCatalog.listServers();
    expect(servers).toHaveLength(1);
    const libs = await platform.plexCatalog.listMusicLibraries();
    expect(libs[0]?.sectionId).toBe('10');
    const search = await platform.plexCatalog.search('miles');
    expect(search.artists[0]?.title).toBe('Miles Davis');
    const artists = await platform.plexCatalog.listArtists({ offset: 0, limit: 25, filter: 'mi' });
    expect(artists.totalSize).toBe(1);
    const albums = await platform.plexCatalog.listArtistAlbums('1');
    expect(albums[0]?.title).toBe('Kind of Blue');
    await expect(platform.plexCatalog.listAlbumTracks('2')).resolves.toEqual([]);
    const imported = await platform.plexCatalog.importTrack('30');
    expect(imported.trackId).toBe('trk-0123456789abcdef');
    const thumb = await platform.plexCatalog.getThumbDataUrl?.('/library/metadata/2/thumb/1');
    expect(thumb).toBe('data:image/jpeg;base64,abcd');
    const albumUrl = await platform.plexCatalog.openAlbumInWeb?.({
      trackId: 'trk-0123456789abcdef',
      serverMachineId: 'srv-1',
      ratingKey: '42',
      parentRatingKey: '777',
    });
    expect(albumUrl).toContain('777');
    await platform.plexCatalog.disconnect();

    expect(
      mock.calls.some(
        (c) =>
          c.cmd === 'plex_open_album_web' &&
          c.args?.serverMachineId === 'srv-1' &&
          c.args?.parentRatingKey === '777',
      ),
    ).toBe(true);

    expect(mock.calls.some((c) => c.cmd === 'plex_set_allow_relay' && c.args?.allow === true)).toBe(
      true,
    );
    expect(mock.calls.some((c) => c.cmd === 'plex_disconnect')).toBe(true);
  });
});

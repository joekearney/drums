import { findPreferredDrumPort, type MidiPortInfo, type MidiTransport } from '../midi';
import {
  BeatTimeline,
  DEFAULT_BPM,
  DEFAULT_TIME_SIGNATURE,
  clampBpm,
  classifyBeatAccent,
} from './beatTimeline';
import type {
  BeatEvent,
  BeatListener,
  BeatSnapshot,
  BpmChangeListener,
  ClickSubdivision,
  ClockDiagnostics,
  ClockMode,
  ClockSource,
  ClockState,
  ClockStateListener,
  TimeSignature,
} from './types';

export const MIDI_CLOCK_PPQN = 24;

const MIDI_CLOCK_TICK = [0xf8] as const;
const MIDI_START = [0xfa] as const;
const MIDI_STOP = [0xfc] as const;

const LOOKAHEAD_INTERVAL_MS = 20;
const SCHEDULE_AHEAD_MS = 80;
const START_LEAD_MS = 40;

export interface MidiClockOutOptions {
  readonly transport: MidiTransport;
  /** Explicit output port ID, or empty string to auto-prefer V51/Roland. */
  readonly midiOutputId?: string;
  readonly bpm?: number;
  readonly timeSignature?: TimeSignature;
  readonly subdivision?: ClickSubdivision;
  readonly accentDownbeat?: boolean;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly manualOffsetMs?: number;
  readonly now?: () => number;
  readonly lookaheadIntervalMs?: number;
  readonly scheduleAheadMs?: number;
  readonly startLeadMs?: number;
}

/**
 * Lookahead MIDI 1.0 Clock master transmitting `0xFA` (Start), 24 PPQN `0xF8` (Timing Clock),
 * and `0xFC` (Stop) over a selected `MidiTransport` output port.
 *
 * Roland V51 note (`docs/HARDWARE_V51.md`): requires setting V51 `Sync Mode = EXTERNAL`
 * and arming `CLICK`. V51 locks its tempo knob and ignores `0xFC` Stop in `EXTERNAL` mode.
 */
export class MidiClockOut implements ClockSource {
  readonly mode: ClockMode = 'midi-clock-out';

  private readonly transport: MidiTransport;
  private readonly now: () => number;
  private readonly lookaheadIntervalMs: number;
  private readonly scheduleAheadMs: number;
  private readonly startLeadMs: number;
  private readonly timeline = new BeatTimeline();
  private readonly visualTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly unsubscribeTransportState: () => void;

  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;
  private midiOutputId: string;
  private activeOutputId: string | null = null;
  private bpm: number;
  private timeSignature: TimeSignature;
  private subdivision: ClickSubdivision;
  private accentDownbeat: boolean;
  private volume: number;
  private muted: boolean;
  private manualOffsetMs: number;

  private currentBar = 1;
  private currentBeatInBar = 1;
  private nextTickIndex = 0;
  private lastStartPerfMs: number | null = null;

  private readonly beatListeners = new Set<BeatListener>();
  private readonly bpmListeners = new Set<BpmChangeListener>();
  private readonly stateListeners = new Set<ClockStateListener>();

  constructor(options: MidiClockOutOptions) {
    this.transport = options.transport;
    this.now = options.now ?? (() => performance.now());
    this.lookaheadIntervalMs = options.lookaheadIntervalMs ?? LOOKAHEAD_INTERVAL_MS;
    this.scheduleAheadMs = options.scheduleAheadMs ?? SCHEDULE_AHEAD_MS;
    this.startLeadMs = options.startLeadMs ?? START_LEAD_MS;
    this.midiOutputId = options.midiOutputId ?? '';
    this.bpm = clampBpm(options.bpm ?? DEFAULT_BPM);
    this.timeSignature = options.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this.subdivision = options.subdivision ?? 1;
    this.accentDownbeat = options.accentDownbeat ?? false;
    this.volume = Math.max(0, Math.min(1, options.volume ?? 0.8));
    this.muted = options.muted ?? false;
    this.manualOffsetMs = options.manualOffsetMs ?? 0;

    this.unsubscribeTransportState = this.transport.subscribeState(() => {
      this.notifyState();
    });
  }

  resolveOutputPort(): MidiPortInfo | null {
    const connected = this.transport.getOutputs().filter((p) => p.state === 'connected');
    if (this.midiOutputId) {
      return connected.find((p) => p.id === this.midiOutputId) ?? null;
    }
    return findPreferredDrumPort(connected) ?? connected[0] ?? null;
  }

  setMidiOutputId(outputId: string): void {
    if (this.midiOutputId === outputId) {
      return;
    }
    this.midiOutputId = outputId;
    this.notifyState();
  }

  start(): void {
    if (this.isRunning) {
      return;
    }
    const output = this.resolveOutputPort();
    if (!output) {
      throw new Error(
        'No connected MIDI output port available. Connect your V51 (MIDI Tx/Rx Sw = ON) or select an output port.',
      );
    }

    const startPerfMs = this.now() + this.startLeadMs;
    this.activeOutputId = output.id;
    this.lastStartPerfMs = startPerfMs;
    this.timeline.start(startPerfMs, this.bpm, this.timeSignature);
    this.isRunning = true;
    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.nextTickIndex = 0;

    this.transport.send(output.id, MIDI_START, startPerfMs);
    this.scheduleAhead();
    this.schedulerTimer = setInterval(() => {
      if (this.isRunning) {
        this.scheduleAhead();
      }
    }, this.lookaheadIntervalMs);

    this.notifyState();
  }

  stop(): void {
    if (!this.isRunning && this.schedulerTimer === null) {
      return;
    }
    const outputId = this.activeOutputId ?? this.resolveOutputPort()?.id ?? null;
    this.isRunning = false;
    this.activeOutputId = null;
    this.timeline.stop();

    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    for (const timer of this.visualTimers) {
      clearTimeout(timer);
    }
    this.visualTimers.clear();

    if (outputId) {
      this.transport.send(outputId, MIDI_STOP, this.now());
    }

    this.currentBar = 1;
    this.currentBeatInBar = 1;
    this.notifyState();
  }

  dispose(): void {
    this.stop();
    this.unsubscribeTransportState();
  }

  setBpm(bpm: number): void {
    const clamped = clampBpm(bpm);
    if (clamped === this.bpm) {
      return;
    }
    this.bpm = clamped;
    if (this.isRunning) {
      const nextTickPerfMs = this.timeline.getPerfTimeForBeat(this.nextTickIndex / MIDI_CLOCK_PPQN);
      this.timeline.setBpm(nextTickPerfMs, clamped);
    }
    for (const listener of this.bpmListeners) {
      listener(clamped);
    }
    this.notifyState();
  }

  setTimeSignature(ts: TimeSignature): void {
    this.timeSignature = ts;
    this.timeline.setTimeSignature(ts);
    this.notifyState();
  }

  setSubdivision(subdivision: ClickSubdivision): void {
    if (this.subdivision === subdivision) {
      return;
    }
    this.subdivision = subdivision;
    this.notifyState();
  }

  setAccentDownbeat(enabled: boolean): void {
    if (this.accentDownbeat === enabled) {
      return;
    }
    this.accentDownbeat = enabled;
    this.notifyState();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.notifyState();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.notifyState();
  }

  setManualOffsetMs(offsetMs: number): void {
    this.manualOffsetMs = Number.isFinite(offsetMs) ? Math.max(-250, Math.min(250, offsetMs)) : 0;
    this.notifyState();
  }

  getBeatAtTimestamp(tsMs: number): BeatSnapshot {
    return this.timeline.getBeatAtTimestamp(tsMs, this.manualOffsetMs);
  }

  getDiagnostics(): ClockDiagnostics {
    const resolved = this.resolveOutputPort();
    return {
      mode: this.mode,
      contextState: this.isRunning ? 'running' : 'stopped',
      sampleRate: null,
      currentTimeSec: null,
      baseLatencyMs: null,
      outputLatencyMs: null,
      autoLatencyMs: 0,
      manualOffsetMs: this.manualOffsetMs,
      sinkId: '',
      midiOutputId: this.midiOutputId || null,
      resolvedMidiOutputName: resolved?.name ?? null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      perfNowMs: Math.round(this.now() * 100) / 100,
      outputTimestampContextTimeSec: null,
      outputTimestampPerfTimeMs: null,
      timelineStartPerfMs:
        this.lastStartPerfMs !== null ? Math.round(this.lastStartPerfMs * 100) / 100 : null,
      startAudioTimeSec: null,
      startAnchorDriftMs: null,
    };
  }

  getState(): ClockState {
    const resolved = this.resolveOutputPort();
    return {
      mode: this.mode,
      isRunning: this.isRunning,
      bpm: this.bpm,
      timeSignature: this.timeSignature,
      subdivision: this.subdivision,
      accentDownbeat: this.accentDownbeat,
      volume: this.volume,
      muted: this.muted,
      manualOffsetMs: this.manualOffsetMs,
      autoLatencyMs: 0,
      sinkId: '',
      supportsSetSinkId: false,
      midiOutputId: this.midiOutputId,
      resolvedMidiOutputName: resolved?.name ?? null,
      externalSyncStatus: 'idle',
      detectedBpm: null,
      currentBar: this.currentBar,
      currentBeatInBar: this.currentBeatInBar,
    };
  }

  onBeat(listener: BeatListener): () => void {
    this.beatListeners.add(listener);
    return () => {
      this.beatListeners.delete(listener);
    };
  }

  onBpmChange(listener: BpmChangeListener): () => void {
    this.bpmListeners.add(listener);
    return () => {
      this.bpmListeners.delete(listener);
    };
  }

  onStateChange(listener: ClockStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private scheduleAhead(): void {
    if (!this.isRunning || !this.activeOutputId) {
      return;
    }
    const horizonMs = this.now() + this.scheduleAheadMs;
    const numerator = this.timeSignature.numerator;

    while (this.isRunning) {
      const tickPerfMs = this.timeline.getPerfTimeForBeat(this.nextTickIndex / MIDI_CLOCK_PPQN);
      if (tickPerfMs >= horizonMs) {
        break;
      }

      this.transport.send(this.activeOutputId, MIDI_CLOCK_TICK, tickPerfMs);

      if (this.nextTickIndex % MIDI_CLOCK_PPQN === 0) {
        const beatIndex = this.nextTickIndex / MIDI_CLOCK_PPQN;
        const barIndex = Math.floor(beatIndex / numerator);
        const beatInBar = (beatIndex % numerator) + 1;
        const accent = classifyBeatAccent(beatInBar, 0, this.timeSignature);
        const event: BeatEvent = {
          beatIndex,
          barIndex,
          beatInBar,
          subdivisionIndex: 0,
          subdivision: 1,
          accent,
          bpm: this.bpm,
          audiblePerfTimeMs: tickPerfMs + this.manualOffsetMs,
        };
        this.scheduleVisualBeat(event);
      }

      this.nextTickIndex += 1;
    }
  }

  private scheduleVisualBeat(event: BeatEvent): void {
    const waitMs = Math.max(0, event.audiblePerfTimeMs - this.now());
    const timer = setTimeout(() => {
      this.visualTimers.delete(timer);
      if (!this.isRunning) {
        return;
      }
      this.currentBar = event.barIndex + 1;
      this.currentBeatInBar = event.beatInBar;
      for (const listener of this.beatListeners) {
        listener(event);
      }
      this.notifyState();
    }, waitMs);
    this.visualTimers.add(timer);
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }
}

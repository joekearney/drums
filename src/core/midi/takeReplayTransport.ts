import { MidiMessageParser } from './parser';
import type {
  MidiConnectionState,
  MidiEvent,
  MidiEventListener,
  MidiPortInfo,
  MidiStateListener,
  MidiTransport,
} from './types';

export const SIMULATED_MIDI_PORT_ID = 'sim-take-replay';
export const SIMULATED_MIDI_PORT_NAME = 'Simulated Take';

const LOOKAHEAD_INTERVAL_MS = 20;
const SCHEDULE_AHEAD_MS = 60;
const DEFAULT_CHANNEL = 10;
const DEFAULT_TAIL_BEATS = 0.5;
const DEFAULT_STANDALONE_TAIL_MS = 500;

export interface MidiReplayHit {
  readonly beatPosition: number;
  readonly bpmAtHit: number;
  readonly timestampMs: number;
  readonly note: number;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hiHatCc4: number | null;
}

export interface MidiReplaySequence {
  readonly id: string;
  readonly title: string;
  readonly beatsPerBar: number;
  readonly hits: readonly MidiReplayHit[];
}

export interface ReplayClockSnapshot {
  readonly isRunning: boolean;
  readonly beatPosition: number;
  readonly beatDurationMs: number;
}

export type ReplayClockAnchor = (perfMs: number) => ReplayClockSnapshot;

export interface TakeReplayStatus {
  readonly isPlaying: boolean;
  readonly sequenceId: string | null;
  readonly sequenceTitle: string | null;
  readonly emittedHits: number;
  readonly totalHits: number;
  readonly progress: number;
}

export type TakeReplayStatusListener = (status: TakeReplayStatus) => void;

export type TakeReplayPortVisibility = 'always' | 'while-playing';

export interface TakeReplayTimers {
  readonly now?: () => number;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
}

export interface TakeReplayTransportOptions {
  readonly portId?: string;
  readonly portName?: string;
  readonly portVisibility?: TakeReplayPortVisibility;
  readonly timers?: TakeReplayTimers;
}

export interface TakeReplayStartOptions {
  readonly clockAnchor?: ReplayClockAnchor;
  readonly getPerfTimeForBeat?: (beat: number) => number;
  readonly trimLeadingEmptyBars?: boolean;
  readonly channel?: number;
  readonly tailBeats?: number;
  readonly standaloneTailMs?: number;
  readonly onComplete?: () => void;
}

interface ScheduledReplayHit {
  readonly hit: MidiReplayHit;
  readonly scheduledBeat: number;
  readonly standaloneOffsetMs: number;
}

function clamp7(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(127, Math.round(value)));
}

function clampChannelNibble(channel: number): number {
  if (!Number.isFinite(channel)) return DEFAULT_CHANNEL - 1;
  return Math.max(0, Math.min(15, Math.round(channel) - 1));
}

function defaultNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export class TakeReplayMidiTransport implements MidiTransport {
  private readonly portId: string;
  private readonly portName: string;
  private readonly portVisibility: TakeReplayPortVisibility;
  private readonly now: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  private readonly parser = new MidiMessageParser();
  private readonly eventListeners = new Set<MidiEventListener>();
  private readonly stateListeners = new Set<MidiStateListener>();
  private readonly statusListeners = new Set<TakeReplayStatusListener>();

  private state: MidiConnectionState = 'idle';
  private enabledInputIds: ReadonlySet<string> | null = null;
  private isPlaying = false;
  private runGeneration = 0;

  private sequenceId: string | null = null;
  private sequenceTitle: string | null = null;
  private scheduledHits: ScheduledReplayHit[] = [];
  private nextHitIndex = 0;
  private emittedHits = 0;
  private lastEmittedHiHatCc4: number | null = null;
  private channelNibble = DEFAULT_CHANNEL - 1;
  private beatsPerBar = 4;
  private endBeat = 0;
  private standaloneStartMs = 0;
  private standaloneEndMs = 0;
  private clockAnchor: ReplayClockAnchor | null = null;
  private getPerfTimeForBeat: ((beat: number) => number) | null = null;
  private onComplete: (() => void) | null = null;

  private lookaheadTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options?: TakeReplayTransportOptions) {
    this.portId = options?.portId ?? SIMULATED_MIDI_PORT_ID;
    this.portName = options?.portName ?? SIMULATED_MIDI_PORT_NAME;
    this.portVisibility = options?.portVisibility ?? 'always';
    this.now = options?.timers?.now ?? defaultNow;
    this.setIntervalFn = options?.timers?.setInterval ?? globalThis.setInterval.bind(globalThis);
    this.clearIntervalFn =
      options?.timers?.clearInterval ?? globalThis.clearInterval.bind(globalThis);
    this.setTimeoutFn = options?.timers?.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.clearTimeoutFn = options?.timers?.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  }

  async connect(): Promise<void> {
    if (this.portVisibility === 'always') {
      this.state = 'connected';
      this.parser.reset();
      this.notifyState();
    }
  }

  disconnect(): void {
    this.stop();
    this.state = 'idle';
    this.parser.reset();
    this.notifyState();
  }

  isSysexEnabled(): boolean {
    return false;
  }

  getState(): MidiConnectionState {
    if (this.portVisibility === 'while-playing') {
      return this.isPlaying ? 'connected' : 'idle';
    }
    return this.isPlaying ? 'connected' : this.state;
  }

  getError(): string | null {
    return null;
  }

  getInputs(): readonly MidiPortInfo[] {
    if (this.portVisibility === 'while-playing' && !this.isPlaying) {
      return [];
    }
    return [
      {
        id: this.portId,
        name: this.portName,
        manufacturer: 'Simulated',
        state: 'connected',
        type: 'input',
      },
    ];
  }

  getOutputs(): readonly MidiPortInfo[] {
    return [];
  }

  setEnabledInputIds(ids: ReadonlySet<string> | null): void {
    this.enabledInputIds = ids === null ? null : new Set(ids);
  }

  send(): void {
    // Replay source is input-only.
  }

  subscribeEvents(listener: MidiEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  subscribeState(listener: MidiStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  getReplayStatus(): TakeReplayStatus {
    const totalHits = this.scheduledHits.length;
    const progress =
      totalHits > 0 ? Math.min(1, this.emittedHits / totalHits) : this.isPlaying ? 0 : 0;
    return {
      isPlaying: this.isPlaying,
      sequenceId: this.sequenceId,
      sequenceTitle: this.sequenceTitle,
      emittedHits: this.emittedHits,
      totalHits,
      progress,
    };
  }

  subscribeReplayStatus(listener: TakeReplayStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  start(sequence: MidiReplaySequence, options?: TakeReplayStartOptions): void {
    this.stop();

    const hits = sequence.hits;
    if (hits.length === 0) {
      options?.onComplete?.();
      return;
    }

    const sortedHits = hits
      .map((hit, idx) => ({ hit, idx }))
      .sort((a, b) => {
        if (a.hit.beatPosition !== b.hit.beatPosition) {
          return a.hit.beatPosition - b.hit.beatPosition;
        }
        if (a.hit.timestampMs !== b.hit.timestampMs) {
          return a.hit.timestampMs - b.hit.timestampMs;
        }
        return a.idx - b.idx;
      })
      .map((entry) => entry.hit);

    const beatsPerBar = Math.max(1, Math.round(sequence.beatsPerBar) || 4);
    const firstHit = sortedHits[0];
    const lastHit = sortedHits[sortedHits.length - 1];
    if (!firstHit || !lastHit) {
      options?.onComplete?.();
      return;
    }

    const trimLeading = options?.trimLeadingEmptyBars ?? true;
    const barOffset = trimLeading
      ? Math.max(0, Math.floor(firstHit.beatPosition / beatsPerBar))
      : 0;
    const beatShift = barOffset * beatsPerBar;
    const originTsMs = firstHit.timestampMs;

    this.scheduledHits = sortedHits.map((hit) => ({
      hit,
      scheduledBeat: hit.beatPosition - beatShift,
      standaloneOffsetMs: Math.max(0, hit.timestampMs - originTsMs),
    }));

    const tailBeats = options?.tailBeats ?? DEFAULT_TAIL_BEATS;
    const lastScheduled = this.scheduledHits[this.scheduledHits.length - 1];
    const lastScheduledBeat = lastScheduled?.scheduledBeat ?? 0;
    const lastStandaloneOffsetMs = lastScheduled?.standaloneOffsetMs ?? 0;
    const standaloneTailMs = options?.standaloneTailMs ?? DEFAULT_STANDALONE_TAIL_MS;

    this.runGeneration += 1;
    this.isPlaying = true;
    this.sequenceId = sequence.id;
    this.sequenceTitle = sequence.title;
    this.nextHitIndex = 0;
    this.emittedHits = 0;
    this.lastEmittedHiHatCc4 = null;
    this.channelNibble = clampChannelNibble(options?.channel ?? DEFAULT_CHANNEL);
    this.beatsPerBar = beatsPerBar;
    this.endBeat = Math.max(
      lastScheduledBeat + tailBeats,
      Math.ceil(Math.max(lastScheduledBeat, 0) / beatsPerBar) * beatsPerBar + tailBeats,
    );
    this.clockAnchor = options?.clockAnchor ?? null;
    this.getPerfTimeForBeat = options?.getPerfTimeForBeat ?? null;
    this.standaloneStartMs = this.now();
    this.standaloneEndMs = this.standaloneStartMs + lastStandaloneOffsetMs + standaloneTailMs;
    this.onComplete = options?.onComplete ?? null;
    this.parser.reset();

    this.notifyState();
    this.notifyStatus();

    const activeGen = this.runGeneration;
    this.tick(activeGen);
    if (this.isPlaying && this.runGeneration === activeGen) {
      this.lookaheadTimer = this.setIntervalFn(() => {
        this.tick(activeGen);
      }, LOOKAHEAD_INTERVAL_MS);
    }
  }

  stop(): void {
    const wasPlaying = this.isPlaying;
    this.runGeneration += 1;
    this.clearTimers();
    this.isPlaying = false;
    this.sequenceId = null;
    this.sequenceTitle = null;
    this.scheduledHits = [];
    this.nextHitIndex = 0;
    this.emittedHits = 0;
    this.lastEmittedHiHatCc4 = null;
    this.clockAnchor = null;
    this.getPerfTimeForBeat = null;
    this.onComplete = null;
    this.parser.reset();

    if (wasPlaying) {
      this.notifyState();
      this.notifyStatus();
    }
  }

  private clearTimers(): void {
    if (this.lookaheadTimer !== null) {
      this.clearIntervalFn(this.lookaheadTimer);
      this.lookaheadTimer = null;
    }
    for (const timer of this.pendingTimers) {
      this.clearTimeoutFn(timer);
    }
    this.pendingTimers.clear();
  }

  private tick(generation: number): void {
    if (!this.isPlaying || this.runGeneration !== generation) {
      return;
    }

    const nowMs = this.now();

    if (this.clockAnchor) {
      const snap = this.clockAnchor(nowMs);
      if (!snap.isRunning) {
        return;
      }
      const beatDurationMs =
        Number.isFinite(snap.beatDurationMs) && snap.beatDurationMs > 0
          ? snap.beatDurationMs
          : 60000 / 120;

      while (this.nextHitIndex < this.scheduledHits.length) {
        const entry = this.scheduledHits[this.nextHitIndex];
        if (!entry) break;
        const targetPerfMs = this.getPerfTimeForBeat
          ? this.getPerfTimeForBeat(entry.scheduledBeat)
          : nowMs + (entry.scheduledBeat - snap.beatPosition) * beatDurationMs;
        if (targetPerfMs > nowMs + SCHEDULE_AHEAD_MS) {
          break;
        }
        this.nextHitIndex += 1;
        this.scheduleHit(entry.hit, targetPerfMs, nowMs, generation);
      }

      if (
        this.nextHitIndex >= this.scheduledHits.length &&
        this.emittedHits >= this.scheduledHits.length &&
        snap.beatPosition >= this.endBeat &&
        this.beatsPerBar > 0
      ) {
        this.finishPlayback();
      }
      return;
    }

    // Standalone wall-clock mode
    while (this.nextHitIndex < this.scheduledHits.length) {
      const entry = this.scheduledHits[this.nextHitIndex];
      if (!entry) break;
      const targetPerfMs = this.standaloneStartMs + entry.standaloneOffsetMs;
      if (targetPerfMs > nowMs + SCHEDULE_AHEAD_MS) {
        break;
      }
      this.nextHitIndex += 1;
      this.scheduleHit(entry.hit, targetPerfMs, nowMs, generation);
    }

    if (
      this.nextHitIndex >= this.scheduledHits.length &&
      this.emittedHits >= this.scheduledHits.length &&
      nowMs >= this.standaloneEndMs
    ) {
      this.finishPlayback();
    }
  }

  private scheduleHit(
    hit: MidiReplayHit,
    targetPerfMs: number,
    nowMs: number,
    generation: number,
  ): void {
    const delayMs = Math.max(0, targetPerfMs - nowMs);
    const timer = this.setTimeoutFn(() => {
      this.pendingTimers.delete(timer);
      if (!this.isPlaying || this.runGeneration !== generation) {
        return;
      }
      this.emitHit(hit, targetPerfMs);
    }, delayMs);
    this.pendingTimers.add(timer);
  }

  private emitHit(hit: MidiReplayHit, targetPerfMs: number): void {
    const ch = this.channelNibble;
    const vel7 = clamp7(hit.velocity7);
    const note = clamp7(hit.note);

    if (hit.hiHatCc4 !== null) {
      const hh = clamp7(hit.hiHatCc4);
      if (hh !== this.lastEmittedHiHatCc4) {
        this.lastEmittedHiHatCc4 = hh;
        this.emitRawBytes([0xb0 | ch, 4, hh], targetPerfMs - 0.8);
      }
    }

    if (hit.velocity14 !== vel7 << 7) {
      const lsb = hit.velocity14 & 0x7f;
      this.emitRawBytes([0xb0 | ch, 88, lsb], targetPerfMs - 0.4);
    }

    this.emitRawBytes([0x90 | ch, note, vel7], targetPerfMs);
    this.emittedHits += 1;
    this.notifyStatus();
  }

  private emitRawBytes(bytes: readonly number[], timestampMs: number): void {
    if (this.enabledInputIds !== null && !this.enabledInputIds.has(this.portId)) {
      return;
    }
    const parsed: MidiEvent | null = this.parser.parse({
      portId: this.portId,
      portName: this.portName,
      timestampMs,
      data: new Uint8Array(bytes),
    });
    if (parsed === null) {
      return;
    }
    for (const listener of this.eventListeners) {
      listener(parsed);
    }
  }

  private finishPlayback(): void {
    const cb = this.onComplete;
    this.stop();
    cb?.();
  }

  private notifyState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  private notifyStatus(): void {
    const status = this.getReplayStatus();
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}

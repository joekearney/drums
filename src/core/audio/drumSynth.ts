import type { InstrumentGroupId } from '../kit';

export const HIHAT_CLOSED_CC4 = 64;
export const HIHAT_OPEN_CC4 = 25;

export type DrumSynthVoice =
  | 'kick'
  | 'snare'
  | 'snare-rim'
  | 'snare-xstick'
  | 'hihat-closed'
  | 'hihat-open'
  | 'hihat-pedal'
  | 'tom-high'
  | 'tom-mid'
  | 'tom-floor'
  | 'ride'
  | 'ride-bell'
  | 'crash'
  | 'other';

export interface DrumSynthTrigger {
  readonly note: number;
  readonly velocity7: number;
  readonly hiHatCc4: number | null;
  readonly groupId?: InstrumentGroupId;
  readonly articulationId?: string;
}

export interface DrumSynthVoiceParams {
  readonly voice: DrumSynthVoice;
  /** `0` = tightly closed, `1` = fully open (scales hi-hat decay). */
  readonly openness: number;
}

export interface DrumSynthOptions {
  readonly volume?: number;
  readonly muted?: boolean;
  readonly sinkId?: string;
}

export interface WebAudioDrumSynthOptions extends DrumSynthOptions {
  readonly createContext?: () => AudioContext;
}

export interface DrumSynth {
  isMuted(): boolean;
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
  setSinkId(sinkId: string): Promise<void>;
  prepare(): Promise<void>;
  trigger(input: DrumSynthTrigger): void;
  dispose(): void;
}

interface AudioContextWithSink extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

const DEFAULT_VOLUME = 0.75;
const MASTER_HEADROOM = 0.7;
const NOISE_DURATION_SEC = 1.0;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function velocityToGain(velocity7: number): number {
  const clamped = Number.isFinite(velocity7) ? Math.max(1, Math.min(127, velocity7)) : 64;
  return Math.pow(clamped / 127, 1.35);
}

function resolveHiHatOpenness(
  hiHatCc4: number | null,
  articulationId: string | undefined,
  note: number,
): { readonly voice: 'hihat-closed' | 'hihat-open'; readonly openness: number } {
  if (hiHatCc4 !== null && Number.isFinite(hiHatCc4)) {
    if (hiHatCc4 >= HIHAT_CLOSED_CC4) {
      return { voice: 'hihat-closed', openness: 0 };
    }
    if (hiHatCc4 <= HIHAT_OPEN_CC4) {
      return { voice: 'hihat-open', openness: 1 };
    }
    const openness = clamp01((HIHAT_CLOSED_CC4 - hiHatCc4) / (HIHAT_CLOSED_CC4 - HIHAT_OPEN_CC4));
    return { voice: 'hihat-open', openness };
  }

  if (articulationId) {
    if (articulationId.includes('closed')) {
      return { voice: 'hihat-closed', openness: 0 };
    }
    if (articulationId.includes('open')) {
      return { voice: 'hihat-open', openness: 1 };
    }
  }

  if (note === 22 || note === 42) {
    return { voice: 'hihat-closed', openness: 0 };
  }
  return { voice: 'hihat-open', openness: 1 };
}

export function resolveDrumSynthVoice(trigger: DrumSynthTrigger): DrumSynthVoiceParams {
  const { note, hiHatCc4, groupId, articulationId } = trigger;
  const art = articulationId?.toLowerCase() ?? '';

  if (groupId === 'kick' || art.startsWith('kick') || note === 35 || note === 36) {
    return { voice: 'kick', openness: 0 };
  }

  if (groupId === 'hihat-foot' || art === 'hihat-pedal' || note === 44) {
    return { voice: 'hihat-pedal', openness: 0 };
  }

  if (
    groupId === 'hihat-stick' ||
    art.startsWith('hihat-') ||
    note === 22 ||
    note === 26 ||
    note === 42 ||
    note === 46
  ) {
    return resolveHiHatOpenness(hiHatCc4, art, note);
  }

  if (groupId === 'snare' || art.startsWith('snare') || note === 37 || note === 38 || note === 40) {
    if (art.includes('xstick') || note === 37) {
      return { voice: 'snare-xstick', openness: 0 };
    }
    if (art.includes('rim') || note === 40) {
      return { voice: 'snare-rim', openness: 0 };
    }
    return { voice: 'snare', openness: 0 };
  }

  if (
    groupId === 'toms' ||
    art.startsWith('tom') ||
    note === 39 ||
    note === 41 ||
    note === 43 ||
    note === 45 ||
    note === 47 ||
    note === 48 ||
    note === 50 ||
    note === 58
  ) {
    if (
      art.includes('tom1') ||
      (art.includes('high') && !art.includes('floor')) ||
      note === 48 ||
      note === 50
    ) {
      return { voice: 'tom-high', openness: 0 };
    }
    if (
      art.includes('tom2') ||
      art.includes('low-mid') ||
      (art.includes('tom-low') && !art.includes('floor')) ||
      note === 45 ||
      note === 47
    ) {
      return { voice: 'tom-mid', openness: 0 };
    }
    return { voice: 'tom-floor', openness: 0 };
  }

  if (art === 'ride-bell' || note === 53) {
    return { voice: 'ride-bell', openness: 0 };
  }

  if (art.startsWith('ride') || note === 51 || note === 59) {
    return { voice: 'ride', openness: 0 };
  }

  if (
    groupId === 'cymbals' ||
    art.startsWith('crash') ||
    art.startsWith('splash') ||
    art.startsWith('china') ||
    art.includes('cymbal') ||
    note === 28 ||
    note === 49 ||
    note === 52 ||
    note === 55 ||
    note === 57
  ) {
    return { voice: 'crash', openness: 0 };
  }

  return { voice: 'other', openness: 0 };
}

export class WebAudioDrumSynth implements DrumSynth {
  private readonly createContextFn: (() => AudioContext) | null;
  private ctx: AudioContextWithSink | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private activeOpenHatGain: GainNode | null = null;
  private sinkReadyPromise: Promise<void> | null = null;
  private volume: number;
  private muted: boolean;
  private sinkId: string;

  constructor(options?: WebAudioDrumSynthOptions) {
    this.volume = clamp01(options?.volume ?? DEFAULT_VOLUME);
    this.muted = options?.muted ?? false;
    this.sinkId = options?.sinkId ?? '';
    this.createContextFn =
      options?.createContext ??
      (typeof AudioContext !== 'undefined'
        ? () => new AudioContext({ latencyHint: 'interactive' })
        : null);
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  setVolume(volume: number): void {
    this.volume = clamp01(volume);
  }

  async setSinkId(sinkId: string): Promise<void> {
    this.sinkId = sinkId;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.setSinkId !== 'function') {
      return;
    }
    try {
      await ctx.setSinkId(sinkId);
    } catch {
      // Ignore unsupported or stale persisted audio sink IDs.
    }
  }

  async prepare(): Promise<void> {
    const ctx = this.ensureContext();
    if (!ctx) {
      return;
    }
    if (this.sinkReadyPromise) {
      await this.sinkReadyPromise;
    }
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Ignore autoplay restrictions until next user gesture.
      }
    }
  }

  trigger(input: DrumSynthTrigger): void {
    if (this.muted || this.volume <= 0) {
      return;
    }
    const ctx = this.ensureContext();
    const out = this.masterGain;
    if (!ctx || !out) {
      return;
    }

    const { voice, openness } = resolveDrumSynthVoice(input);
    const gain = velocityToGain(input.velocity7) * this.volume;
    const t = ctx.currentTime + 0.002;

    switch (voice) {
      case 'kick':
        this.playKick(ctx, out, t, gain);
        break;
      case 'snare':
        this.playSnare(ctx, out, t, gain, 1800, 210, 120, 0.14);
        break;
      case 'snare-rim':
        this.playSnare(ctx, out, t, gain, 2600, 310, 160, 0.13);
        break;
      case 'snare-xstick':
        this.playXStick(ctx, out, t, gain);
        break;
      case 'hihat-closed':
        this.chokeOpenHat(t);
        this.playHiHat(ctx, out, t, gain * 0.65, 0.05, false);
        break;
      case 'hihat-open':
        this.chokeOpenHat(t);
        this.playHiHat(ctx, out, t, gain * 0.72, 0.05 + openness * 0.28, true);
        break;
      case 'hihat-pedal':
        this.chokeOpenHat(t);
        this.playHiHatPedal(ctx, out, t, gain * 0.55);
        break;
      case 'tom-high':
        this.playTom(ctx, out, t, gain, 210, 125, 0.2);
        break;
      case 'tom-mid':
        this.playTom(ctx, out, t, gain, 165, 95, 0.24);
        break;
      case 'tom-floor':
        this.playTom(ctx, out, t, gain, 120, 62, 0.3);
        break;
      case 'ride':
        this.playRide(ctx, out, t, gain * 0.6);
        break;
      case 'ride-bell':
        this.playRideBell(ctx, out, t, gain * 0.65);
        break;
      case 'crash':
        this.playCrash(ctx, out, t, gain * 0.68);
        break;
      case 'other':
        this.playOther(ctx, out, t, gain * 0.6);
        break;
    }
  }

  dispose(): void {
    this.activeOpenHatGain = null;
    this.noiseBuffer = null;
    this.masterGain = null;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }

  private ensureContext(): AudioContextWithSink | null {
    if (this.ctx) {
      return this.ctx;
    }
    if (!this.createContextFn) {
      return null;
    }

    const ctx = this.createContextFn() as AudioContextWithSink;
    const master = ctx.createGain();
    master.gain.setValueAtTime(MASTER_HEADROOM, ctx.currentTime);

    if (typeof ctx.createDynamicsCompressor === 'function') {
      const comp = ctx.createDynamicsCompressor();
      master.connect(comp);
      comp.connect(ctx.destination);
    } else {
      master.connect(ctx.destination);
    }

    this.ctx = ctx;
    this.masterGain = master;
    this.noiseBuffer = this.buildNoiseBuffer(ctx);

    if (this.sinkId && typeof ctx.setSinkId === 'function') {
      const pending = ctx
        .setSinkId(this.sinkId)
        .catch(() => {
          // Ignore invalid persisted sink IDs.
        })
        .finally(() => {
          if (this.sinkReadyPromise === pending) {
            this.sinkReadyPromise = null;
          }
        });
      this.sinkReadyPromise = pending;
    }

    return ctx;
  }

  private buildNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const sampleRate = ctx.sampleRate || 44100;
    const length = Math.max(1, Math.floor(sampleRate * NOISE_DURATION_SEC));
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  private chokeOpenHat(t: number): void {
    const active = this.activeOpenHatGain;
    if (!active) {
      return;
    }
    this.activeOpenHatGain = null;
    try {
      active.gain.cancelScheduledValues(t);
      active.gain.setTargetAtTime(0.0001, t, 0.008);
    } catch {
      // Ignore already-ended node errors on minimal stubs.
    }
  }

  private playNoise(
    ctx: AudioContext,
    out: AudioNode,
    t: number,
    peakGain: number,
    decaySec: number,
    filterType: BiquadFilterType,
    freqHz: number,
    q = 1,
  ): GainNode | null {
    if (!this.noiseBuffer) {
      return null;
    }
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(freqHz, t);
    filter.Q.setValueAtTime(q, t);

    const env = ctx.createGain();
    env.gain.setValueAtTime(Math.max(0.0001, peakGain), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + decaySec);

    src.connect(filter);
    filter.connect(env);
    env.connect(out);
    src.start(t);
    src.stop(t + decaySec + 0.02);
    return env;
  }

  private playKick(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(44, t + 0.12);

    env.gain.setValueAtTime(Math.max(0.0001, gain * 0.95), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);

    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + 0.18);

    // Subtle beater click for definition on laptop/tablet speakers.
    this.playNoise(ctx, out, t, gain * 0.25, 0.015, 'bandpass', 1100, 1.5);
  }

  private playSnare(
    ctx: AudioContext,
    out: AudioNode,
    t: number,
    gain: number,
    noiseFreqHz: number,
    bodyStartHz: number,
    bodyEndHz: number,
    decaySec: number,
  ): void {
    this.playNoise(ctx, out, t, gain * 0.72, decaySec, 'bandpass', noiseFreqHz, 0.85);

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(bodyStartHz, t);
    osc.frequency.exponentialRampToValueAtTime(bodyEndHz, t + 0.06);

    env.gain.setValueAtTime(Math.max(0.0001, gain * 0.5), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.085);

    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + 0.1);
  }

  private playXStick(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    this.playNoise(ctx, out, t, gain * 0.55, 0.038, 'bandpass', 1600, 3.2);
  }

  private playHiHat(
    ctx: AudioContext,
    out: AudioNode,
    t: number,
    gain: number,
    decaySec: number,
    trackAsOpen: boolean,
  ): void {
    const env = this.playNoise(ctx, out, t, gain, decaySec, 'highpass', 7500, 0.9);
    if (trackAsOpen && env) {
      this.activeOpenHatGain = env;
    }
  }

  private playHiHatPedal(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    this.playNoise(ctx, out, t, gain, 0.045, 'highpass', 6000, 1.1);
  }

  private playTom(
    ctx: AudioContext,
    out: AudioNode,
    t: number,
    gain: number,
    startHz: number,
    endHz: number,
    decaySec: number,
  ): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(startHz, t);
    osc.frequency.exponentialRampToValueAtTime(endHz, t + decaySec * 0.75);

    env.gain.setValueAtTime(Math.max(0.0001, gain * 0.85), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + decaySec);

    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + decaySec + 0.02);
  }

  private playRide(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    this.playNoise(ctx, out, t, gain * 0.65, 0.28, 'highpass', 6500, 0.8);

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(2800, t);
    env.gain.setValueAtTime(Math.max(0.0001, gain * 0.14), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + 0.26);
  }

  private playRideBell(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    this.playNoise(ctx, out, t, gain * 0.4, 0.06, 'highpass', 6000, 1.0);
    for (const freqHz of [1520, 2980]) {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqHz, t);
      env.gain.setValueAtTime(Math.max(0.0001, gain * 0.26), t);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);
      osc.connect(env);
      env.connect(out);
      osc.start(t);
      osc.stop(t + 0.36);
    }
  }

  private playCrash(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    this.playNoise(ctx, out, t, gain * 0.85, 0.72, 'highpass', 4200, 0.65);
  }

  private playOther(ctx: AudioContext, out: AudioNode, t: number, gain: number): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(520, t);
    osc.frequency.exponentialRampToValueAtTime(330, t + 0.05);
    env.gain.setValueAtTime(Math.max(0.0001, gain * 0.6), t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.075);
    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + 0.09);
  }
}

import { describe, expect, it, vi } from 'vitest';
import {
  HIHAT_CLOSED_CC4,
  HIHAT_OPEN_CC4,
  WebAudioDrumSynth,
  resolveDrumSynthVoice,
  velocityToGain,
} from './drumSynth';

function createFakeAudioParam() {
  return {
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn(),
  };
}

function createFakeAudioContext() {
  const oscNodes: Array<{
    type: OscillatorType;
    frequency: ReturnType<typeof createFakeAudioParam>;
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  const bufferSources: Array<{
    buffer: unknown;
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  const gainNodes: Array<{
    gain: ReturnType<typeof createFakeAudioParam>;
    connect: ReturnType<typeof vi.fn>;
  }> = [];

  const ctx = {
    state: 'suspended' as AudioContextState,
    sampleRate: 44100,
    currentTime: 1.5,
    destination: { id: 'dest' },
    resume: vi.fn(async () => {
      ctx.state = 'running';
    }),
    close: vi.fn(async () => {
      ctx.state = 'closed';
    }),
    createGain: vi.fn(() => {
      const node = { gain: createFakeAudioParam(), connect: vi.fn() };
      gainNodes.push(node);
      return node;
    }),
    createOscillator: vi.fn(() => {
      const node = {
        type: 'sine' as OscillatorType,
        frequency: createFakeAudioParam(),
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      };
      oscNodes.push(node);
      return node;
    }),
    createBuffer: vi.fn((_channels: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    })),
    createBufferSource: vi.fn(() => {
      const node = {
        buffer: null as unknown,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      };
      bufferSources.push(node);
      return node;
    }),
    createBiquadFilter: vi.fn(() => ({
      type: 'highpass' as BiquadFilterType,
      frequency: createFakeAudioParam(),
      Q: createFakeAudioParam(),
      connect: vi.fn(),
    })),
    createDynamicsCompressor: vi.fn(() => ({
      connect: vi.fn(),
    })),
  };

  return {
    ctx: ctx as unknown as AudioContext,
    raw: ctx,
    oscNodes,
    bufferSources,
    gainNodes,
  };
}

describe('drumSynth voice resolution', () => {
  it('maps kit articulations and MIDI fallbacks accurately', () => {
    expect(resolveDrumSynthVoice({ note: 36, velocity7: 90, hiHatCc4: null }).voice).toBe('kick');
    expect(resolveDrumSynthVoice({ note: 38, velocity7: 90, hiHatCc4: null }).voice).toBe('snare');
    expect(resolveDrumSynthVoice({ note: 40, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'snare-rim',
    );
    expect(resolveDrumSynthVoice({ note: 37, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'snare-xstick',
    );
    expect(resolveDrumSynthVoice({ note: 44, velocity7: 60, hiHatCc4: null }).voice).toBe(
      'hihat-pedal',
    );
    expect(resolveDrumSynthVoice({ note: 48, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'tom-high',
    );
    expect(resolveDrumSynthVoice({ note: 45, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'tom-mid',
    );
    expect(resolveDrumSynthVoice({ note: 43, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'tom-floor',
    );
    expect(resolveDrumSynthVoice({ note: 51, velocity7: 90, hiHatCc4: null }).voice).toBe('ride');
    expect(resolveDrumSynthVoice({ note: 53, velocity7: 90, hiHatCc4: null }).voice).toBe(
      'ride-bell',
    );
    expect(resolveDrumSynthVoice({ note: 55, velocity7: 110, hiHatCc4: null }).voice).toBe('crash');
    expect(resolveDrumSynthVoice({ note: 75, velocity7: 80, hiHatCc4: null }).voice).toBe('other');

    // Explicit kit articulation overrides raw note number.
    expect(
      resolveDrumSynthVoice({
        note: 99,
        velocity7: 90,
        hiHatCc4: null,
        groupId: 'toms',
        articulationId: 'tom1-head',
      }).voice,
    ).toBe('tom-high');
  });

  it('scales hi-hat openness from CC#4 and falls back to articulation/note', () => {
    const closed = resolveDrumSynthVoice({
      note: 26,
      velocity7: 80,
      hiHatCc4: HIHAT_CLOSED_CC4 + 10,
    });
    expect(closed).toEqual({ voice: 'hihat-closed', openness: 0 });

    const open = resolveDrumSynthVoice({
      note: 26,
      velocity7: 80,
      hiHatCc4: HIHAT_OPEN_CC4 - 10,
    });
    expect(open).toEqual({ voice: 'hihat-open', openness: 1 });

    const half = resolveDrumSynthVoice({
      note: 26,
      velocity7: 80,
      hiHatCc4: Math.round((HIHAT_CLOSED_CC4 + HIHAT_OPEN_CC4) / 2),
    });
    expect(half.voice).toBe('hihat-open');
    expect(half.openness).toBeGreaterThan(0);
    expect(half.openness).toBeLessThan(1);

    expect(resolveDrumSynthVoice({ note: 26, velocity7: 80, hiHatCc4: null })).toEqual({
      voice: 'hihat-open',
      openness: 1,
    });
    expect(resolveDrumSynthVoice({ note: 42, velocity7: 80, hiHatCc4: null })).toEqual({
      voice: 'hihat-closed',
      openness: 0,
    });
  });

  it('velocityToGain increases monotonically within (0, 1]', () => {
    const low = velocityToGain(1);
    const mid = velocityToGain(64);
    const high = velocityToGain(127);
    expect(low).toBeGreaterThan(0);
    expect(low).toBeLessThan(mid);
    expect(mid).toBeLessThan(high);
    expect(high).toBeCloseTo(1, 6);
  });
});

describe('WebAudioDrumSynth', () => {
  it('prepares/resumes context, schedules nodes when unmuted, and stays silent when muted', async () => {
    const fake = createFakeAudioContext();
    const synth = new WebAudioDrumSynth({ createContext: () => fake.ctx });

    await synth.prepare();
    expect(fake.raw.resume).toHaveBeenCalledTimes(1);

    synth.trigger({ note: 36, velocity7: 100, hiHatCc4: null });
    expect(fake.oscNodes.length).toBe(1);
    expect(fake.bufferSources.length).toBe(1);

    synth.setMuted(true);
    synth.trigger({ note: 38, velocity7: 100, hiHatCc4: null });
    expect(fake.oscNodes.length).toBe(1);
    expect(fake.bufferSources.length).toBe(1);

    synth.dispose();
    expect(fake.raw.close).toHaveBeenCalledTimes(1);
  });

  it('chokes an active open hi-hat when a closed or pedal hi-hat triggers', () => {
    const fake = createFakeAudioContext();
    const synth = new WebAudioDrumSynth({ createContext: () => fake.ctx });

    // Trigger open hi-hat -> index 0 is masterGain, index 1 is open hat envelope.
    synth.trigger({ note: 26, velocity7: 90, hiHatCc4: 10 });
    const openHatGain = fake.gainNodes[1];
    expect(openHatGain).toBeDefined();
    expect(openHatGain!.gain.setTargetAtTime).not.toHaveBeenCalled();

    // Closed hi-hat should choke the open hat envelope.
    synth.trigger({ note: 26, velocity7: 70, hiHatCc4: 90 });
    expect(openHatGain!.gain.cancelScheduledValues).toHaveBeenCalledTimes(1);
    expect(openHatGain!.gain.setTargetAtTime).toHaveBeenCalledTimes(1);

    // Open hat again, then pedal chick chokes it.
    synth.trigger({ note: 46, velocity7: 80, hiHatCc4: 5 });
    const secondOpenHatGain = fake.gainNodes[3];
    expect(secondOpenHatGain).toBeDefined();
    synth.trigger({ note: 44, velocity7: 70, hiHatCc4: 100 });
    expect(secondOpenHatGain!.gain.setTargetAtTime).toHaveBeenCalledTimes(1);
  });
});

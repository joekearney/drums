import type { InstrumentGroupId } from '../kit';
import { classifyTimingZone, type QuantizedHit } from '../timing';
import type { DrumNoteHead, DrumVoiceId, DrumVoiceSpec } from './types';

export const GHOST_NOTE_MAX_VELOCITY = 35;
export const ACCENT_MIN_VELOCITY = 105;
/** Roland VH-14D CC#4 pedal position: higher = more closed, lower = more open. */
export const HIHAT_CLOSED_CC4_THRESHOLD = 64;
export const HIHAT_OPEN_CC4_THRESHOLD = 25;

export const DRUM_VOICE_SPECS: Readonly<Record<DrumVoiceId, DrumVoiceSpec>> = {
  kick: {
    voiceId: 'kick',
    staffKey: 'f/4',
    notehead: 'normal',
    stemVoice: 'feet',
    label: 'Kick',
  },
  'hihat-pedal': {
    voiceId: 'hihat-pedal',
    staffKey: 'd/4',
    notehead: 'x',
    stemVoice: 'feet',
    label: 'Hi-Hat Pedal',
  },
  snare: {
    voiceId: 'snare',
    staffKey: 'c/5',
    notehead: 'normal',
    stemVoice: 'hands',
    label: 'Snare',
  },
  'snare-xstick': {
    voiceId: 'snare-xstick',
    staffKey: 'c/5',
    notehead: 'circle-x',
    stemVoice: 'hands',
    label: 'Cross-Stick',
  },
  'snare-rim': {
    voiceId: 'snare-rim',
    staffKey: 'c/5',
    notehead: 'diamond',
    stemVoice: 'hands',
    label: 'Snare Rim',
  },
  'tom-high': {
    voiceId: 'tom-high',
    staffKey: 'e/5',
    notehead: 'normal',
    stemVoice: 'hands',
    label: 'High Tom',
  },
  'tom-mid': {
    voiceId: 'tom-mid',
    staffKey: 'd/5',
    notehead: 'normal',
    stemVoice: 'hands',
    label: 'Mid Tom',
  },
  'tom-floor': {
    voiceId: 'tom-floor',
    staffKey: 'a/4',
    notehead: 'normal',
    stemVoice: 'hands',
    label: 'Floor Tom',
  },
  'tom-low-floor': {
    voiceId: 'tom-low-floor',
    staffKey: 'g/4',
    notehead: 'normal',
    stemVoice: 'hands',
    label: 'Low Floor Tom',
  },
  'hihat-closed': {
    voiceId: 'hihat-closed',
    staffKey: 'g/5',
    notehead: 'x',
    stemVoice: 'hands',
    label: 'Hi-Hat (Closed)',
  },
  'hihat-open': {
    voiceId: 'hihat-open',
    staffKey: 'g/5',
    notehead: 'x',
    stemVoice: 'hands',
    openHiHat: true,
    label: 'Hi-Hat (Open)',
  },
  ride: {
    voiceId: 'ride',
    staffKey: 'f/5',
    notehead: 'x',
    stemVoice: 'hands',
    label: 'Ride',
  },
  'ride-bell': {
    voiceId: 'ride-bell',
    staffKey: 'f/5',
    notehead: 'diamond',
    stemVoice: 'hands',
    label: 'Ride Bell',
  },
  'crash-1': {
    voiceId: 'crash-1',
    staffKey: 'a/5',
    notehead: 'x',
    stemVoice: 'hands',
    label: 'Crash 1',
  },
  'crash-2': {
    voiceId: 'crash-2',
    staffKey: 'b/5',
    notehead: 'x',
    stemVoice: 'hands',
    label: 'Crash 2',
  },
  other: {
    voiceId: 'other',
    staffKey: 'e/5',
    notehead: 'x',
    stemVoice: 'hands',
    label: 'Percussion',
  },
};

const ARTICULATION_TO_VOICE: Readonly<Record<string, DrumVoiceId>> = {
  // Kick
  kick: 'kick',
  'kick-acoustic': 'kick',

  // Snare
  'snare-head': 'snare',
  'snare-brush': 'snare',
  'snare-xstick': 'snare-xstick',
  'snare-rim': 'snare-rim',

  // Hi-Hat
  'hihat-pedal': 'hihat-pedal',
  'hihat-closed-bow': 'hihat-closed',
  'hihat-closed-edge': 'hihat-closed',
  'hihat-open-bow': 'hihat-open',
  'hihat-open-edge': 'hihat-open',

  // Toms (Roland TD516 / V51 + GM presets)
  'tom1-head': 'tom-high',
  'tom1-rim': 'tom-high',
  'tom-high': 'tom-high',
  'tom-hi-mid': 'tom-high',
  'tom2-head': 'tom-mid',
  'tom2-rim': 'tom-mid',
  'tom-low': 'tom-mid',
  'tom-low-mid': 'tom-mid',
  'tom3-head': 'tom-floor',
  'tom3-rim': 'tom-floor',
  'tom-high-floor': 'tom-floor',
  'tom4-head': 'tom-low-floor',
  'tom4-rim': 'tom-low-floor',
  'tom-low-floor': 'tom-low-floor',

  // Ride & Crash / Cymbals
  'ride-bow': 'ride',
  'ride-edge': 'ride',
  'ride-bell': 'ride-bell',
  'crash1-bow': 'crash-1',
  'crash1-edge': 'crash-1',
  splash: 'crash-1',
  'crash2-bow': 'crash-2',
  'crash2-edge': 'crash-2',
  china: 'crash-2',
  'aux-cymbal-edge': 'crash-2',
};

const GROUP_FALLBACK_VOICE: Readonly<Record<InstrumentGroupId, DrumVoiceId>> = {
  kick: 'kick',
  snare: 'snare',
  'hihat-stick': 'hihat-closed',
  'hihat-foot': 'hihat-pedal',
  toms: 'tom-mid',
  cymbals: 'crash-1',
  other: 'other',
};

const STAFF_ORDER: Readonly<Record<string, number>> = {
  'd/4': 0,
  'f/4': 2,
  'g/4': 3,
  'a/4': 4,
  'b/4': 5,
  'c/5': 6,
  'd/5': 7,
  'e/5': 8,
  'f/5': 9,
  'g/5': 10,
  'a/5': 11,
  'b/5': 12,
};

export function compareStaffKeyAsc(a: string, b: string): number {
  return (STAFF_ORDER[a] ?? 6) - (STAFF_ORDER[b] ?? 6);
}

export function mapArticulationToVoiceId(
  articulationId: string | undefined,
  groupId: InstrumentGroupId | undefined,
  hiHatCc4: number | null,
): DrumVoiceId {
  let voiceId: DrumVoiceId =
    (articulationId !== undefined ? ARTICULATION_TO_VOICE[articulationId] : undefined) ??
    (groupId !== undefined ? GROUP_FALLBACK_VOICE[groupId] : 'other');

  // Refine open vs. closed hi-hat stick hits using VH-14D / module CC#4 pedal position when present.
  if (hiHatCc4 !== null && (voiceId === 'hihat-open' || voiceId === 'hihat-closed')) {
    if (hiHatCc4 >= HIHAT_CLOSED_CC4_THRESHOLD) {
      voiceId = 'hihat-closed';
    } else if (hiHatCc4 <= HIHAT_OPEN_CC4_THRESHOLD) {
      voiceId = 'hihat-open';
    }
  }

  return voiceId;
}

export function resolveHitVoice(
  qHit: QuantizedHit,
  noteId: string,
  isFlam = false,
  onTimeHalfWidthMs?: number,
): { readonly spec: DrumVoiceSpec; readonly noteHead: DrumNoteHead } {
  const voiceId = mapArticulationToVoiceId(
    qHit.hit.articulationId,
    qHit.hit.groupId,
    qHit.hit.hiHatCc4,
  );
  const spec = DRUM_VOICE_SPECS[voiceId];
  const noteHead: DrumNoteHead = {
    id: noteId,
    voiceId,
    staffKey: spec.staffKey,
    notehead: spec.notehead,
    padLabel: qHit.hit.padLabel ?? spec.label,
    midiNote: qHit.hit.midiNote,
    velocity7: qHit.hit.velocity7,
    hiHatCc4: qHit.hit.hiHatCc4,
    errorMs: qHit.errorMs,
    errorPctOfSubdivision: qHit.errorPctOfSubdivision,
    zone: classifyTimingZone(qHit.errorMs, onTimeHalfWidthMs),
    isOutlier: qHit.isOutlier,
    isGhost: voiceId === 'snare' && qHit.hit.velocity7 < GHOST_NOTE_MAX_VELOCITY,
    isAccent: qHit.hit.velocity7 > ACCENT_MIN_VELOCITY,
    isFlam,
    openHiHat: Boolean(spec.openHiHat),
  };
  return { spec, noteHead };
}

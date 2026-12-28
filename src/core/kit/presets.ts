import type { InstrumentGroupId, InstrumentGroupMeta, KitProfile, PadArticulation } from './types';

export const INSTRUMENT_GROUPS: readonly InstrumentGroupMeta[] = [
  { id: 'kick', label: 'Kick', shortLabel: 'Kick', defaultIncluded: true, order: 0 },
  { id: 'snare', label: 'Snare', shortLabel: 'Snare', defaultIncluded: true, order: 1 },
  {
    id: 'hihat-stick',
    label: 'Hi-Hat (Stick)',
    shortLabel: 'HH Stick',
    defaultIncluded: true,
    order: 2,
  },
  {
    id: 'hihat-foot',
    label: 'Hi-Hat (Foot)',
    shortLabel: 'HH Foot',
    defaultIncluded: false,
    order: 3,
  },
  { id: 'toms', label: 'Toms', shortLabel: 'Toms', defaultIncluded: true, order: 4 },
  { id: 'cymbals', label: 'Cymbals', shortLabel: 'Cymbals', defaultIncluded: true, order: 5 },
  { id: 'other', label: 'Other / Aux', shortLabel: 'Other', defaultIncluded: true, order: 6 },
];

export const INSTRUMENT_GROUP_MAP: Readonly<Record<InstrumentGroupId, InstrumentGroupMeta>> = {
  kick: INSTRUMENT_GROUPS[0]!,
  snare: INSTRUMENT_GROUPS[1]!,
  'hihat-stick': INSTRUMENT_GROUPS[2]!,
  'hihat-foot': INSTRUMENT_GROUPS[3]!,
  toms: INSTRUMENT_GROUPS[4]!,
  cymbals: INSTRUMENT_GROUPS[5]!,
  other: INSTRUMENT_GROUPS[6]!,
};

export function getInstrumentGroup(id: InstrumentGroupId): InstrumentGroupMeta {
  return INSTRUMENT_GROUP_MAP[id];
}

function art(
  id: string,
  label: string,
  groupId: InstrumentGroupId,
  defaultIncluded?: boolean,
): PadArticulation {
  return {
    id,
    label,
    groupId,
    defaultIncluded: defaultIncluded ?? INSTRUMENT_GROUP_MAP[groupId].defaultIncluded,
  };
}

export const ROLAND_V51_TD516_PROFILE: KitProfile = {
  id: 'roland-v51-td516',
  name: 'Roland TD516 (V51)',
  description: 'Empirical note map captured from Roland V51 + standard V-Drums fallbacks.',
  source: 'builtin',
  noteMap: {
    // Observed directly on TD516 / V51
    26: art('hihat-open-edge', 'Hi-Hat Edge (Open)', 'hihat-stick'),
    28: art('aux-cymbal-edge', 'Cymbal / Aux Edge', 'cymbals'),
    36: art('kick', 'Kick', 'kick'),
    38: art('snare-head', 'Snare Head', 'snare'),
    40: art('snare-rim', 'Snare Rim', 'snare'),
    43: art('tom3-head', 'Tom 3 (Floor)', 'toms'),
    44: art('hihat-pedal', 'Hi-Hat Pedal (Chick)', 'hihat-foot', false),
    45: art('tom2-head', 'Tom 2', 'toms'),
    46: art('hihat-open-bow', 'Hi-Hat Bow (Open)', 'hihat-stick'),
    47: art('tom2-rim', 'Tom 2 Rim', 'toms'),
    48: art('tom1-head', 'Tom 1', 'toms'),
    51: art('ride-bow', 'Ride Bow', 'cymbals'),
    52: art('crash2-edge', 'Crash 2 / China Edge', 'cymbals'),
    53: art('ride-bell', 'Ride Bell', 'cymbals'),
    55: art('crash1-edge', 'Crash 1 / Splash Edge', 'cymbals'),
    // Standard Roland V-Drums fallback notes
    22: art('hihat-closed-edge', 'Hi-Hat Edge (Closed)', 'hihat-stick'),
    23: art('snare-brush', 'Snare Brush', 'snare'),
    37: art('snare-xstick', 'Snare Cross-Stick', 'snare'),
    39: art('tom3-rim', 'Tom 3 Rim', 'toms'),
    41: art('tom4-head', 'Tom 4 (Low Floor)', 'toms'),
    42: art('hihat-closed-bow', 'Hi-Hat Bow (Closed)', 'hihat-stick'),
    49: art('crash1-bow', 'Crash 1 Bow', 'cymbals'),
    50: art('tom1-rim', 'Tom 1 Rim', 'toms'),
    57: art('crash2-bow', 'Crash 2 Bow', 'cymbals'),
    58: art('tom4-rim', 'Tom 4 Rim', 'toms'),
    59: art('ride-edge', 'Ride Edge', 'cymbals'),
  },
};

export const GENERAL_MIDI_DRUMS_PROFILE: KitProfile = {
  id: 'general-midi-drums',
  name: 'General MIDI Drums',
  description: 'Standard GM Level 1 drum map (notes 35–81) for non-Roland kits and DAWs.',
  source: 'builtin',
  noteMap: {
    35: art('kick-acoustic', 'Acoustic Bass Drum', 'kick'),
    36: art('kick', 'Bass Drum 1', 'kick'),
    37: art('snare-xstick', 'Side Stick', 'snare'),
    38: art('snare-head', 'Acoustic Snare', 'snare'),
    39: art('hand-clap', 'Hand Clap', 'other'),
    40: art('snare-rim', 'Electric Snare', 'snare'),
    41: art('tom-low-floor', 'Low Floor Tom', 'toms'),
    42: art('hihat-closed-bow', 'Closed Hi-Hat', 'hihat-stick'),
    43: art('tom-high-floor', 'High Floor Tom', 'toms'),
    44: art('hihat-pedal', 'Pedal Hi-Hat', 'hihat-foot', false),
    45: art('tom-low', 'Low Tom', 'toms'),
    46: art('hihat-open-bow', 'Open Hi-Hat', 'hihat-stick'),
    47: art('tom-low-mid', 'Low-Mid Tom', 'toms'),
    48: art('tom-hi-mid', 'Hi-Mid Tom', 'toms'),
    49: art('crash1-bow', 'Crash Cymbal 1', 'cymbals'),
    50: art('tom-high', 'High Tom', 'toms'),
    51: art('ride-bow', 'Ride Cymbal 1', 'cymbals'),
    52: art('china', 'Chinese Cymbal', 'cymbals'),
    53: art('ride-bell', 'Ride Bell', 'cymbals'),
    54: art('tambourine', 'Tambourine', 'other'),
    55: art('splash', 'Splash Cymbal', 'cymbals'),
    56: art('cowbell', 'Cowbell', 'other'),
    57: art('crash2-bow', 'Crash Cymbal 2', 'cymbals'),
    58: art('vibraslap', 'Vibraslap', 'other'),
    59: art('ride-edge', 'Ride Cymbal 2', 'cymbals'),
    60: art('bongo-hi', 'Hi Bongo', 'other'),
    61: art('bongo-lo', 'Low Bongo', 'other'),
    62: art('conga-mute', 'Mute Hi Conga', 'other'),
    63: art('conga-open-hi', 'Open Hi Conga', 'other'),
    64: art('conga-lo', 'Low Conga', 'other'),
    65: art('timbale-hi', 'High Timbale', 'other'),
    66: art('timbale-lo', 'Low Timbale', 'other'),
    67: art('agogo-hi', 'High Agogo', 'other'),
    68: art('agogo-lo', 'Low Agogo', 'other'),
    69: art('cabasa', 'Cabasa', 'other'),
    70: art('maracas', 'Maracas', 'other'),
    71: art('whistle-short', 'Short Whistle', 'other'),
    72: art('whistle-long', 'Long Whistle', 'other'),
    73: art('guiro-short', 'Short Guiro', 'other'),
    74: art('guiro-long', 'Long Guiro', 'other'),
    75: art('claves', 'Claves', 'other'),
    76: art('woodblock-hi', 'Hi Wood Block', 'other'),
    77: art('woodblock-lo', 'Low Wood Block', 'other'),
    78: art('cuica-mute', 'Mute Cuica', 'other'),
    79: art('cuica-open', 'Open Cuica', 'other'),
    80: art('triangle-mute', 'Mute Triangle', 'other'),
    81: art('triangle-open', 'Open Triangle', 'other'),
  },
};

export const BUILTIN_KIT_PROFILES: readonly KitProfile[] = [
  ROLAND_V51_TD516_PROFILE,
  GENERAL_MIDI_DRUMS_PROFILE,
];

export function getBuiltinKitProfile(id: string): KitProfile | undefined {
  return BUILTIN_KIT_PROFILES.find((profile) => profile.id === id);
}

export const LEARNABLE_ARTICULATIONS: readonly PadArticulation[] = [
  art('kick', 'Kick', 'kick'),
  art('snare-head', 'Snare Head', 'snare'),
  art('snare-rim', 'Snare Rim', 'snare'),
  art('snare-xstick', 'Snare Cross-Stick', 'snare'),
  art('snare-brush', 'Snare Brush', 'snare'),
  art('hihat-open-bow', 'Hi-Hat Bow (Open)', 'hihat-stick'),
  art('hihat-open-edge', 'Hi-Hat Edge (Open)', 'hihat-stick'),
  art('hihat-closed-bow', 'Hi-Hat Bow (Closed)', 'hihat-stick'),
  art('hihat-closed-edge', 'Hi-Hat Edge (Closed)', 'hihat-stick'),
  art('hihat-pedal', 'Hi-Hat Pedal (Chick)', 'hihat-foot', false),
  art('tom1-head', 'Tom 1 Head', 'toms'),
  art('tom1-rim', 'Tom 1 Rim', 'toms'),
  art('tom2-head', 'Tom 2 Head', 'toms'),
  art('tom2-rim', 'Tom 2 Rim', 'toms'),
  art('tom3-head', 'Tom 3 Head', 'toms'),
  art('tom3-rim', 'Tom 3 Rim', 'toms'),
  art('tom4-head', 'Tom 4 Head', 'toms'),
  art('tom4-rim', 'Tom 4 Rim', 'toms'),
  art('crash1-bow', 'Crash 1 Bow', 'cymbals'),
  art('crash1-edge', 'Crash 1 Edge', 'cymbals'),
  art('crash2-bow', 'Crash 2 Bow', 'cymbals'),
  art('crash2-edge', 'Crash 2 Edge', 'cymbals'),
  art('ride-bow', 'Ride Bow', 'cymbals'),
  art('ride-edge', 'Ride Edge', 'cymbals'),
  art('ride-bell', 'Ride Bell', 'cymbals'),
  art('aux1-head', 'Aux 1 Head', 'other'),
  art('aux1-rim', 'Aux 1 Rim', 'other'),
  art('aux2-head', 'Aux 2 Head', 'other'),
  art('aux2-rim', 'Aux 2 Rim', 'other'),
  art('aux3-head', 'Aux 3 Head', 'other'),
  art('aux3-rim', 'Aux 3 Rim', 'other'),
  art('aux4-head', 'Aux 4 Head', 'other'),
  art('aux4-rim', 'Aux 4 Rim', 'other'),
];

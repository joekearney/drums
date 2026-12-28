import { getInstrumentGroup } from './presets';
import type {
  GroupInclusionOverrides,
  InstrumentGroupId,
  KitOverrideMap,
  KitProfile,
  PadArticulation,
  ResolvedPadHit,
} from './types';

export function isGroupIncluded(
  groupId: InstrumentGroupId,
  groupOverrides?: GroupInclusionOverrides,
): boolean {
  const override = groupOverrides?.[groupId];
  if (override !== undefined) {
    return override;
  }
  return getInstrumentGroup(groupId).defaultIncluded;
}

export function getEffectiveNoteMap(
  profile: KitProfile,
  overrides?: KitOverrideMap,
): Record<number, PadArticulation> {
  const merged: Record<number, PadArticulation> = { ...profile.noteMap };
  if (overrides) {
    for (const [noteKey, articulation] of Object.entries(overrides)) {
      const note = Number(noteKey);
      if (Number.isInteger(note) && note >= 0 && note <= 127) {
        merged[note] = articulation;
      }
    }
  }
  return merged;
}

export function resolveKitNote(
  profile: KitProfile,
  note: number,
  overrides?: KitOverrideMap,
  groupOverrides?: GroupInclusionOverrides,
): ResolvedPadHit {
  const overrideArticulation = overrides?.[note];
  const profileArticulation = profile.noteMap[note];

  let articulation: PadArticulation;
  let isMapped = true;
  let isOverride = false;

  if (overrideArticulation !== undefined) {
    articulation = overrideArticulation;
    isOverride = true;
  } else if (profileArticulation !== undefined) {
    articulation = profileArticulation;
  } else {
    isMapped = false;
    articulation = {
      id: `unmapped-${note}`,
      label: `Note ${note}`,
      groupId: 'other',
      defaultIncluded: true,
    };
  }

  const group = getInstrumentGroup(articulation.groupId);
  const groupOverride = groupOverrides?.[articulation.groupId];
  const isIncluded = groupOverride !== undefined ? groupOverride : articulation.defaultIncluded;

  return {
    note,
    articulation,
    group,
    isMapped,
    isIncluded,
    isOverride,
  };
}

export function findNotesForArticulation(
  profile: KitProfile,
  articulationId: string,
  overrides?: KitOverrideMap,
): number[] {
  const effective = getEffectiveNoteMap(profile, overrides);
  const notes: number[] = [];
  for (const [noteKey, articulation] of Object.entries(effective)) {
    if (articulation.id === articulationId) {
      const note = Number(noteKey);
      if (Number.isInteger(note)) {
        notes.push(note);
      }
    }
  }
  return notes.sort((a, b) => a - b);
}

export type InstrumentGroupId =
  'snare' | 'kick' | 'hihat-stick' | 'hihat-foot' | 'toms' | 'cymbals' | 'other';

export interface InstrumentGroupMeta {
  readonly id: InstrumentGroupId;
  readonly label: string;
  readonly shortLabel: string;
  readonly defaultIncluded: boolean;
  readonly order: number;
}

export interface PadArticulation {
  readonly id: string;
  readonly label: string;
  readonly groupId: InstrumentGroupId;
  readonly defaultIncluded: boolean;
  /** 1-indexed MIDI channel when known from hardware query; `null` means GLOBAL. */
  readonly channel?: number | null;
}

export interface HardwareKitMetadata {
  readonly manufacturer: string;
  readonly model: string;
  readonly kitNumber: number;
  readonly kitName: string;
  readonly firmware?: string;
  readonly kitTempoBpm?: number;
}

export interface KitProfile {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'builtin' | 'hardware' | 'custom';
  readonly noteMap: Readonly<Record<number, PadArticulation>>;
  readonly hardwareMeta?: HardwareKitMetadata;
}

export type KitOverrideMap = Readonly<Record<number, PadArticulation>>;
export type GroupInclusionOverrides = Readonly<Partial<Record<InstrumentGroupId, boolean>>>;

export interface ResolvedPadHit {
  readonly note: number;
  readonly articulation: PadArticulation;
  readonly group: InstrumentGroupMeta;
  readonly isMapped: boolean;
  readonly isIncluded: boolean;
  readonly isOverride: boolean;
}

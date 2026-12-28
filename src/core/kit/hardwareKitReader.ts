import type { MidiPortInfo, MidiTransport } from '../midi';
import type { KitProfile } from './types';

export interface HardwareIdentity {
  readonly deviceId: number;
  readonly manufacturerId: number;
  readonly familyCode: readonly [number, number];
  readonly memberCode: readonly [number, number];
  readonly softwareRevision: readonly [number, number, number, number];
  readonly firmwareLabel: string;
}

export interface HardwareKitReadOptions {
  readonly inputPortId?: string;
  readonly outputPortId?: string;
  readonly deviceId?: number;
  readonly timeoutMs?: number;
  readonly interPacketDelayMs?: number;
}

export interface HardwareKitReadResult {
  readonly profile: KitProfile;
  readonly identity: HardwareIdentity | null;
  readonly kitNumber: number;
  readonly kitName: string;
  readonly kitTempoBpm: number | null;
}

/**
 * Vendor-neutral interface for deriving a `KitProfile` directly from a connected drum module.
 */
export interface HardwareKitReader {
  readonly id: string;
  readonly label: string;
  canRead(inputs: readonly MidiPortInfo[], outputs: readonly MidiPortInfo[]): boolean;
  readCurrentKit(
    transport: MidiTransport,
    options?: HardwareKitReadOptions,
  ): Promise<HardwareKitReadResult>;
}

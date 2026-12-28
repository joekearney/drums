import type { HardwareIdentity } from './hardwareKitReader';

export const ROLAND_MANUFACTURER_ID = 0x41;
export const ROLAND_CMD_RQ1 = 0x11;
export const ROLAND_CMD_DT1 = 0x12;
export const ROLAND_DEFAULT_DEVICE_ID = 0x10;
export const ROLAND_BROADCAST_DEVICE_ID = 0x7f;

export type RolandAddress = readonly [number, number, number, number];
export type RolandModelId = readonly [number, number, number];

export function rolandChecksum(bytes: readonly number[] | Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    sum += bytes[i] ?? 0;
  }
  const remainder = sum % 128;
  return remainder === 0 ? 0 : 128 - remainder;
}

export function verifyRolandChecksum(
  addrAndData: readonly number[] | Uint8Array,
  checksum: number,
): boolean {
  return rolandChecksum(addrAndData) === (checksum & 0x7f);
}

export function addressToLinear7Bit(addr: RolandAddress): number {
  return (
    (((addr[0] & 0x7f) * 128 + (addr[1] & 0x7f)) * 128 + (addr[2] & 0x7f)) * 128 + (addr[3] & 0x7f)
  );
}

export function linear7BitToAddress(linear: number): RolandAddress {
  let rem = Math.max(0, Math.floor(linear));
  const b3 = rem % 128;
  rem = Math.floor(rem / 128);
  const b2 = rem % 128;
  rem = Math.floor(rem / 128);
  const b1 = rem % 128;
  rem = Math.floor(rem / 128);
  const b0 = rem % 128;
  return [b0, b1, b2, b3];
}

export function addRolandAddress(base: RolandAddress, offset: RolandAddress): RolandAddress {
  return linear7BitToAddress(addressToLinear7Bit(base) + addressToLinear7Bit(offset));
}

export function scaleRolandAddress(step: RolandAddress, count: number): RolandAddress {
  return linear7BitToAddress(addressToLinear7Bit(step) * count);
}

export function decodeNibbles2(b0: number, b1: number): number {
  return ((b0 & 0x0f) << 4) | (b1 & 0x0f);
}

export function decodeNibbles4(b0: number, b1: number, b2: number, b3: number): number {
  return ((b0 & 0x0f) << 12) | ((b1 & 0x0f) << 8) | ((b2 & 0x0f) << 4) | (b3 & 0x0f);
}

export function encodeNibbles4(value: number): [number, number, number, number] {
  const clamped = Math.max(0, Math.min(0xffff, Math.floor(value)));
  return [(clamped >> 12) & 0x0f, (clamped >> 8) & 0x0f, (clamped >> 4) & 0x0f, clamped & 0x0f];
}

export function decodeAscii(bytes: readonly number[] | Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const code = (bytes[i] ?? 0) & 0x7f;
    if (code >= 0x20 && code <= 0x7e) {
      text += String.fromCharCode(code);
    } else if (code === 0) {
      break;
    }
  }
  return text.trim();
}

export function buildUniversalIdentityRequest(deviceId = ROLAND_BROADCAST_DEVICE_ID): Uint8Array {
  return new Uint8Array([0xf0, 0x7e, deviceId & 0x7f, 0x06, 0x01, 0xf7]);
}

export function parseUniversalIdentityReply(bytes: Uint8Array): HardwareIdentity | null {
  // Expected: F0 7E <dev> 06 02 <mfr> <fam1> <fam2> <mem1> <mem2> <sw1> <sw2> <sw3> <sw4> F7
  if (bytes.length < 15) {
    return null;
  }
  if (
    bytes[0] !== 0xf0 ||
    bytes[1] !== 0x7e ||
    bytes[3] !== 0x06 ||
    bytes[4] !== 0x02 ||
    bytes[bytes.length - 1] !== 0xf7
  ) {
    return null;
  }

  const deviceId = bytes[2] ?? 0;
  const manufacturerId = bytes[5] ?? 0;
  const fam1 = bytes[6] ?? 0;
  const fam2 = bytes[7] ?? 0;
  const mem1 = bytes[8] ?? 0;
  const mem2 = bytes[9] ?? 0;
  const sw1 = bytes[10] ?? 0;
  const sw2 = bytes[11] ?? 0;
  const sw3 = bytes[12] ?? 0;
  const sw4 = bytes[13] ?? 0;

  const major = sw1 * 128 + sw2;
  const minor = String(sw3).padStart(2, '0');
  const firmwareLabel = sw4 > 0 ? `${major}.${minor}.${sw4}` : `${major}.${minor}`;

  return {
    deviceId,
    manufacturerId,
    familyCode: [fam1, fam2],
    memberCode: [mem1, mem2],
    softwareRevision: [sw1, sw2, sw3, sw4],
    firmwareLabel,
  };
}

export interface BuildRolandRq1Params {
  readonly deviceId: number;
  readonly modelId: RolandModelId;
  readonly address: RolandAddress;
  readonly size: RolandAddress;
}

export function buildRolandRq1(params: BuildRolandRq1Params): Uint8Array {
  const payload = [
    params.address[0] & 0x7f,
    params.address[1] & 0x7f,
    params.address[2] & 0x7f,
    params.address[3] & 0x7f,
    params.size[0] & 0x7f,
    params.size[1] & 0x7f,
    params.size[2] & 0x7f,
    params.size[3] & 0x7f,
  ];
  const checksum = rolandChecksum(payload);
  return new Uint8Array([
    0xf0,
    ROLAND_MANUFACTURER_ID,
    params.deviceId & 0x7f,
    params.modelId[0] & 0x7f,
    params.modelId[1] & 0x7f,
    params.modelId[2] & 0x7f,
    ROLAND_CMD_RQ1,
    ...payload,
    checksum,
    0xf7,
  ]);
}

export interface BuildRolandDt1Params {
  readonly deviceId: number;
  readonly modelId: RolandModelId;
  readonly address: RolandAddress;
  readonly data: readonly number[] | Uint8Array;
}

export function buildRolandDt1(params: BuildRolandDt1Params): Uint8Array {
  const payload: number[] = [
    params.address[0] & 0x7f,
    params.address[1] & 0x7f,
    params.address[2] & 0x7f,
    params.address[3] & 0x7f,
  ];
  for (let i = 0; i < params.data.length; i += 1) {
    payload.push((params.data[i] ?? 0) & 0x7f);
  }
  const checksum = rolandChecksum(payload);
  return new Uint8Array([
    0xf0,
    ROLAND_MANUFACTURER_ID,
    params.deviceId & 0x7f,
    params.modelId[0] & 0x7f,
    params.modelId[1] & 0x7f,
    params.modelId[2] & 0x7f,
    ROLAND_CMD_DT1,
    ...payload,
    checksum,
    0xf7,
  ]);
}

export interface ParsedRolandDt1 {
  readonly deviceId: number;
  readonly modelId: RolandModelId;
  readonly address: RolandAddress;
  readonly data: Uint8Array;
  readonly checksumValid: boolean;
}

export function parseRolandDt1(
  bytes: Uint8Array,
  expectedModelId?: RolandModelId,
): ParsedRolandDt1 | null {
  // Minimum DT1 frame: F0 41 dev m0 m1 m2 12 a0 a1 a2 a3 sum F7 (13 bytes)
  if (bytes.length < 13) {
    return null;
  }
  if (
    bytes[0] !== 0xf0 ||
    bytes[1] !== ROLAND_MANUFACTURER_ID ||
    bytes[6] !== ROLAND_CMD_DT1 ||
    bytes[bytes.length - 1] !== 0xf7
  ) {
    return null;
  }

  const m0 = bytes[3] ?? 0;
  const m1 = bytes[4] ?? 0;
  const m2 = bytes[5] ?? 0;
  if (
    expectedModelId &&
    (m0 !== expectedModelId[0] || m1 !== expectedModelId[1] || m2 !== expectedModelId[2])
  ) {
    return null;
  }

  const deviceId = bytes[2] ?? 0;
  const a0 = bytes[7] ?? 0;
  const a1 = bytes[8] ?? 0;
  const a2 = bytes[9] ?? 0;
  const a3 = bytes[10] ?? 0;
  const checksum = bytes[bytes.length - 2] ?? 0;
  const addrAndData = bytes.subarray(7, bytes.length - 2);
  const data = bytes.slice(11, bytes.length - 2);

  return {
    deviceId,
    modelId: [m0, m1, m2],
    address: [a0, a1, a2, a3],
    data,
    checksumValid: verifyRolandChecksum(addrAndData, checksum),
  };
}

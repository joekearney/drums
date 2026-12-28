import { describe, expect, it } from 'vitest';
import {
  addRolandAddress,
  addressToLinear7Bit,
  buildRolandDt1,
  buildRolandRq1,
  buildUniversalIdentityRequest,
  decodeAscii,
  decodeNibbles2,
  decodeNibbles4,
  encodeNibbles4,
  linear7BitToAddress,
  parseRolandDt1,
  parseUniversalIdentityReply,
  rolandChecksum,
  scaleRolandAddress,
} from './rolandSysex';
import {
  V51_KIT_MIDI_BYTE_LENGTH,
  V51_KIT_MIDI_SIZE,
  V51_MODEL_ID,
  getV51KitBaseAddress,
} from './v51KitReader';

describe('rolandSysex', () => {
  it('matches official Roland V51 PDF checksum examples and live captures', () => {
    // PDF Example 1 (DT1 Snare Layer A EQ Switch ON) -> 08H
    expect(rolandChecksum([0x04, 0x00, 0x52, 0x21, 0x01])).toBe(0x08);
    // PDF Example 2 (RQ1 Snare Pad Comp Switch) -> 5BH
    expect(rolandChecksum([0x04, 0x02, 0x11, 0x0d, 0x00, 0x00, 0x00, 0x01])).toBe(0x5b);
    // Remainder 0 returns 0
    expect(rolandChecksum([0x40, 0x40])).toBe(0x00);

    // Live V51 capture: [Current] Kit # RQ1
    const rq1 = buildRolandRq1({
      deviceId: 0x10,
      modelId: V51_MODEL_ID,
      address: [0x00, 0x00, 0x00, 0x00],
      size: [0x00, 0x00, 0x00, 0x04],
    });
    expect(Array.from(rq1)).toEqual([
      0xf0, 0x41, 0x10, 0x01, 0x06, 0x01, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04,
      0x7c, 0xf7,
    ]);

    // Live V51 capture: [Current] Kit # DT1 reply -> 0x0071 = 113 -> Kit #114
    const liveReply = new Uint8Array([
      0xf0, 0x41, 0x10, 0x01, 0x06, 0x01, 0x12, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x01,
      0x78, 0xf7,
    ]);
    const parsed = parseRolandDt1(liveReply, V51_MODEL_ID);
    expect(parsed).not.toBeNull();
    expect(parsed?.checksumValid).toBe(true);
    expect(parsed?.deviceId).toBe(0x10);
    expect(
      decodeNibbles4(parsed!.data[0]!, parsed!.data[1]!, parsed!.data[2]!, parsed!.data[3]!),
    ).toBe(113);
  });

  it('performs exact 7-bit Roland address arithmetic', () => {
    expect(getV51KitBaseAddress(0)).toEqual([0x04, 0x00, 0x00, 0x00]);
    expect(getV51KitBaseAddress(1)).toEqual([0x04, 0x04, 0x00, 0x00]);
    expect(getV51KitBaseAddress(199)).toEqual([0x0a, 0x1c, 0x00, 0x00]);

    expect(addressToLinear7Bit(V51_KIT_MIDI_SIZE)).toBe(V51_KIT_MIDI_BYTE_LENGTH);
    expect(linear7BitToAddress(addressToLinear7Bit([0x04, 0x02, 0x11, 0x0d]))).toEqual([
      0x04, 0x02, 0x11, 0x0d,
    ]);
    expect(addRolandAddress([0x04, 0x00, 0x00, 0x00], [0x00, 0x00, 0x02, 0x00])).toEqual([
      0x04, 0x00, 0x02, 0x00,
    ]);
    expect(scaleRolandAddress([0x00, 0x04, 0x00, 0x00], 3)).toEqual([0x00, 0x0c, 0x00, 0x00]);
  });

  it('encodes/decodes nibbles and ASCII cleanly', () => {
    expect(decodeNibbles2(0x0a, 0x0b)).toBe(0xab);
    expect(decodeNibbles4(0x00, 0x00, 0x07, 0x01)).toBe(113);
    expect(encodeNibbles4(113)).toEqual([0x00, 0x00, 0x07, 0x01]);
    expect(encodeNibbles4(1200)).toEqual([0x00, 0x04, 0x0b, 0x00]);
    expect(decodeAscii([0x53, 0x74, 0x75, 0x64, 0x69, 0x6f, 0x20, 0x20])).toBe('Studio');
  });

  it('builds identity request and parses verified live V51 Identity Reply', () => {
    expect(Array.from(buildUniversalIdentityRequest(0x7f))).toEqual([
      0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7,
    ]);
    const liveIdentity = new Uint8Array([
      0xf0, 0x7e, 0x10, 0x06, 0x02, 0x41, 0x01, 0x06, 0x02, 0x00, 0x00, 0x02, 0x01, 0x00, 0xf7,
    ]);
    const parsed = parseUniversalIdentityReply(liveIdentity);
    expect(parsed).toEqual({
      deviceId: 0x10,
      manufacturerId: 0x41,
      familyCode: [0x01, 0x06],
      memberCode: [0x02, 0x00],
      softwareRevision: [0x00, 0x02, 0x01, 0x00],
      firmwareLabel: '2.01',
    });
  });

  it('rejects DT1 frames with mismatched model ID or corrupted checksum', () => {
    const valid = buildRolandDt1({
      deviceId: 0x10,
      modelId: V51_MODEL_ID,
      address: [0x04, 0x00, 0x00, 0x00],
      data: [0x41, 0x42],
    });
    expect(parseRolandDt1(valid, [0x01, 0x06, 0x02])).toBeNull();

    const corrupted = valid.slice();
    corrupted[corrupted.length - 2] = ((corrupted[corrupted.length - 2] ?? 0) + 1) & 0x7f;
    const parsed = parseRolandDt1(corrupted, V51_MODEL_ID);
    expect(parsed?.checksumValid).toBe(false);
  });
});

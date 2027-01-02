import type { ClockMode } from '../clock';
import { getBuiltinKitProfile, resolveKitNote } from '../kit';
import {
  analyzeTimingHits,
  getSubdivisionLabel,
  type NoteTerminology,
  type RawBeatHit,
  type SubdivisionGrid,
} from '../timing';
import {
  SESSION_SCHEMA_VERSION,
  type StoredTake,
  type StoredTrackRef,
  type TakeSummary,
  type TakesExportBundleV1,
  type TimeSignatureTuple,
  type ValidationResult,
} from './types';

function round2(value: number): number {
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r;
}

function round4(value: number): number {
  const r = Math.round(value * 10000) / 10000;
  return r === 0 ? 0 : r;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidClockMode(value: unknown): value is ClockMode {
  return (
    value === 'web-audio' ||
    value === 'midi-clock-out' ||
    value === 'midi-clock-in' ||
    value === 'backing-track'
  );
}

function validateTrackRef(raw: unknown): ValidationResult<StoredTrackRef> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Take "trackRef" must be an object.' };
  }
  if (typeof raw.trackId !== 'string' || raw.trackId.trim().length === 0) {
    return { ok: false, error: 'Take "trackRef.trackId" must be a non-empty string.' };
  }
  if (typeof raw.trackTitle !== 'string' || raw.trackTitle.trim().length === 0) {
    return { ok: false, error: 'Take "trackRef.trackTitle" must be a non-empty string.' };
  }
  if (raw.trackArtist !== undefined && typeof raw.trackArtist !== 'string') {
    return { ok: false, error: 'Take "trackRef.trackArtist" must be a string.' };
  }
  if (typeof raw.beatMapId !== 'string' || raw.beatMapId.trim().length === 0) {
    return { ok: false, error: 'Take "trackRef.beatMapId" must be a non-empty string.' };
  }
  if (
    typeof raw.beatMapRevision !== 'number' ||
    !Number.isInteger(raw.beatMapRevision) ||
    raw.beatMapRevision < 1
  ) {
    return { ok: false, error: 'Take "trackRef.beatMapRevision" must be a positive integer.' };
  }
  if (raw.beatMapStatus !== 'draft' && raw.beatMapStatus !== 'approved') {
    return {
      ok: false,
      error: `Invalid "trackRef.beatMapStatus": ${String(raw.beatMapStatus)}.`,
    };
  }
  if (
    typeof raw.playbackRate !== 'number' ||
    !Number.isFinite(raw.playbackRate) ||
    raw.playbackRate <= 0
  ) {
    return { ok: false, error: 'Take "trackRef.playbackRate" must be a positive finite number.' };
  }
  if (
    raw.startBarIndex !== undefined &&
    (typeof raw.startBarIndex !== 'number' || !Number.isInteger(raw.startBarIndex))
  ) {
    return { ok: false, error: 'Take "trackRef.startBarIndex" must be an integer.' };
  }
  if (
    raw.endBarIndex !== undefined &&
    (typeof raw.endBarIndex !== 'number' || !Number.isInteger(raw.endBarIndex))
  ) {
    return { ok: false, error: 'Take "trackRef.endBarIndex" must be an integer.' };
  }
  if (raw.contentHash !== undefined && typeof raw.contentHash !== 'string') {
    return { ok: false, error: 'Take "trackRef.contentHash" must be a string.' };
  }

  return {
    ok: true,
    value: {
      trackId: raw.trackId,
      trackTitle: raw.trackTitle,
      ...(raw.trackArtist !== undefined ? { trackArtist: raw.trackArtist } : {}),
      beatMapId: raw.beatMapId,
      beatMapRevision: raw.beatMapRevision,
      beatMapStatus: raw.beatMapStatus,
      playbackRate: raw.playbackRate,
      ...(raw.startBarIndex !== undefined ? { startBarIndex: raw.startBarIndex } : {}),
      ...(raw.endBarIndex !== undefined ? { endBarIndex: raw.endBarIndex } : {}),
      ...(raw.contentHash !== undefined ? { contentHash: raw.contentHash } : {}),
    },
  };
}

function isValidSubdivisionGrid(value: unknown): value is SubdivisionGrid {
  return value === 1 || value === 2 || value === 3 || value === 4 || value === 6;
}

function isValidTimeSignatureTuple(value: unknown): value is TimeSignatureTuple {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const num = value[0];
  const den = value[1];
  const validNum = num === 3 || num === 4 || num === 5 || num === 6;
  const validDen = den === 4 || den === 8;
  return validNum && validDen;
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 10) return false;
  return Number.isFinite(Date.parse(value));
}

export function createTakeId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `take-${ts}-${rand}`;
}

export interface ColumnarHitArrays {
  readonly t: number[];
  readonly b: number[];
  readonly bpm: number[];
  readonly n: number[];
  readonly v7: number[];
  readonly v14: number[];
  readonly hh: (number | null)[];
}

export function encodeRawHitsToColumns(hits: readonly RawBeatHit[]): ColumnarHitArrays {
  const t: number[] = [];
  const b: number[] = [];
  const bpm: number[] = [];
  const n: number[] = [];
  const v7: number[] = [];
  const v14: number[] = [];
  const hh: (number | null)[] = [];

  for (const hit of hits) {
    t.push(round2(hit.timestampMs));
    b.push(round4(hit.beatPosition));
    bpm.push(round2(hit.bpmAtHit > 0 && Number.isFinite(hit.bpmAtHit) ? hit.bpmAtHit : 120));
    n.push(clampInt(hit.midiNote, 0, 127));
    v7.push(clampInt(hit.velocity7, 0, 127));
    v14.push(clampInt(hit.velocity14, 0, 16383));
    hh.push(hit.hiHatCc4 === null ? null : clampInt(hit.hiHatCc4, 0, 127));
  }

  return { t, b, bpm, n, v7, v14, hh };
}

export function decodeColumnsToRawHits(take: StoredTake): RawBeatHit[] {
  const len = take.t.length;
  const result: RawBeatHit[] = [];
  for (let i = 0; i < len; i += 1) {
    result.push({
      timestampMs: take.t[i] ?? 0,
      beatPosition: take.b[i] ?? 0,
      bpmAtHit: take.bpm[i] ?? 120,
      midiNote: take.n[i] ?? 0,
      velocity7: take.v7[i] ?? 0,
      velocity14: take.v14[i] ?? 0,
      hiHatCc4: take.hh[i] ?? null,
    });
  }
  return result;
}

export function summarizeTake(take: StoredTake): TakeSummary {
  const hitCount = take.t.length;
  let durationSec = 0;
  let medianBpm = 120;
  let bpmMin = 120;
  let bpmMax = 120;
  let medianMs: number | null = null;
  let iqrMs: number | null = null;

  if (hitCount > 0) {
    let minT = Infinity;
    let maxT = -Infinity;
    for (const ts of take.t) {
      if (ts < minT) minT = ts;
      if (ts > maxT) maxT = ts;
    }
    durationSec = Math.max(0, round2((maxT - minT) / 1000));

    let minB = Infinity;
    let maxB = -Infinity;
    for (const bVal of take.bpm) {
      if (bVal < minB) minB = bVal;
      if (bVal > maxB) maxB = bVal;
    }
    bpmMin = round2(minB);
    bpmMax = round2(maxB);
    medianBpm = round2(medianOf(take.bpm));

    const decoded = decodeColumnsToRawHits(take);
    const profile = getBuiltinKitProfile(take.kitProfileId);
    const qualifying = profile
      ? decoded.filter((hit) => resolveKitNote(profile, hit.midiNote).isIncluded)
      : decoded;

    if (qualifying.length > 0) {
      const analysis = analyzeTimingHits(qualifying, {
        subdivisionMode: take.subdivisionOverride ?? 'auto',
        beatsPerBar: take.timeSignature[0],
      });
      medianMs = round2(analysis.stats.medianMs);
      iqrMs = round2(analysis.stats.iqrMs);
    }
  }

  return {
    id: take.id,
    createdAt: take.createdAt,
    title: take.title,
    kitProfileId: take.kitProfileId,
    clockMode: take.clockMode,
    timeSignature: take.timeSignature,
    subdivisionOverride: take.subdivisionOverride,
    ...(take.trackRef ? { trackRef: take.trackRef } : {}),
    hitCount,
    durationSec,
    medianBpm,
    bpmMin,
    bpmMax,
    medianMs,
    iqrMs,
  };
}

export function generateTakeTitle(
  hits: readonly RawBeatHit[],
  subdivision: SubdivisionGrid | null,
  terminology: NoteTerminology = 'uk',
): string {
  const prefix = subdivision !== null ? getSubdivisionLabel(subdivision, terminology) : 'Take';
  if (hits.length === 0) {
    return prefix;
  }
  let minBpm = Infinity;
  let maxBpm = -Infinity;
  for (const h of hits) {
    const rounded = Math.round(h.bpmAtHit);
    if (rounded < minBpm) minBpm = rounded;
    if (rounded > maxBpm) maxBpm = rounded;
  }
  if (!Number.isFinite(minBpm) || !Number.isFinite(maxBpm)) {
    return prefix;
  }
  if (maxBpm - minBpm >= 2) {
    return `${prefix} @ ${minBpm}–${maxBpm} bpm`;
  }
  return `${prefix} @ ${Math.round(medianOf(hits.map((h) => h.bpmAtHit)))} bpm`;
}

function validateFiniteNumberArray(
  value: unknown,
  field: string,
  expectedLength: number,
  check?: (n: number, index: number) => string | null,
): ValidationResult<number[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `Field "${field}" must be an array.` };
  }
  if (value.length !== expectedLength) {
    return {
      ok: false,
      error: `Column "${field}" length (${value.length}) does not match "t" length (${expectedLength}).`,
    };
  }
  const out: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return { ok: false, error: `Column "${field}[${i}]" must be a finite number.` };
    }
    if (check) {
      const err = check(item, i);
      if (err) {
        return { ok: false, error: err };
      }
    }
    out.push(item);
  }
  return { ok: true, value: out };
}

function validateNullableMidiArray(
  value: unknown,
  field: string,
  expectedLength: number,
): ValidationResult<(number | null)[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `Field "${field}" must be an array.` };
  }
  if (value.length !== expectedLength) {
    return {
      ok: false,
      error: `Column "${field}" length (${value.length}) does not match "t" length (${expectedLength}).`,
    };
  }
  const out: (number | null)[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (item === null) {
      out.push(null);
      continue;
    }
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 127) {
      return {
        ok: false,
        error: `Column "${field}[${i}]" must be null or an integer between 0 and 127.`,
      };
    }
    out.push(item);
  }
  return { ok: true, value: out };
}

export function validateStoredTake(raw: unknown): ValidationResult<StoredTake> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Take payload must be a JSON object.' };
  }
  if (raw.schemaVersion !== SESSION_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported take schemaVersion: ${String(raw.schemaVersion)} (expected ${SESSION_SCHEMA_VERSION}).`,
    };
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    return { ok: false, error: 'Take "id" must be a non-empty string.' };
  }
  if (!isValidIsoTimestamp(raw.createdAt)) {
    return { ok: false, error: 'Take "createdAt" must be a valid ISO timestamp.' };
  }
  if (typeof raw.title !== 'string') {
    return { ok: false, error: 'Take "title" must be a string.' };
  }
  if (typeof raw.kitProfileId !== 'string' || raw.kitProfileId.trim().length === 0) {
    return { ok: false, error: 'Take "kitProfileId" must be a non-empty string.' };
  }
  if (!isValidClockMode(raw.clockMode)) {
    return { ok: false, error: `Invalid take "clockMode": ${String(raw.clockMode)}.` };
  }
  if (!isValidTimeSignatureTuple(raw.timeSignature)) {
    return {
      ok: false,
      error: 'Take "timeSignature" must be a valid [numerator, denominator] tuple.',
    };
  }
  if (raw.subdivisionOverride !== null && !isValidSubdivisionGrid(raw.subdivisionOverride)) {
    return {
      ok: false,
      error: `Invalid take "subdivisionOverride": ${String(raw.subdivisionOverride)}.`,
    };
  }
  if (raw.beatOffset !== undefined) {
    if (
      typeof raw.beatOffset !== 'number' ||
      !Number.isInteger(raw.beatOffset) ||
      Math.abs(raw.beatOffset) > 100000
    ) {
      return { ok: false, error: 'Take "beatOffset" must be an integer.' };
    }
  }
  let trackRef: StoredTrackRef | undefined;
  if (raw.trackRef !== undefined) {
    const refRes = validateTrackRef(raw.trackRef);
    if (!refRes.ok) return refRes;
    trackRef = refRes.value;
  }
  if (!Array.isArray(raw.t)) {
    return { ok: false, error: 'Take column "t" must be an array.' };
  }
  const len = raw.t.length;

  const tRes = validateFiniteNumberArray(raw.t, 't', len);
  if (!tRes.ok) return tRes;
  const bRes = validateFiniteNumberArray(raw.b, 'b', len);
  if (!bRes.ok) return bRes;
  const bpmRes = validateFiniteNumberArray(raw.bpm, 'bpm', len, (val, idx) =>
    val > 0 ? null : `Column "bpm[${idx}]" must be greater than 0.`,
  );
  if (!bpmRes.ok) return bpmRes;
  const nRes = validateFiniteNumberArray(raw.n, 'n', len, (val, idx) =>
    Number.isInteger(val) && val >= 0 && val <= 127
      ? null
      : `Column "n[${idx}]" must be an integer between 0 and 127.`,
  );
  if (!nRes.ok) return nRes;
  const v7Res = validateFiniteNumberArray(raw.v7, 'v7', len, (val, idx) =>
    Number.isInteger(val) && val >= 0 && val <= 127
      ? null
      : `Column "v7[${idx}]" must be an integer between 0 and 127.`,
  );
  if (!v7Res.ok) return v7Res;
  const v14Res = validateFiniteNumberArray(raw.v14, 'v14', len, (val, idx) =>
    Number.isInteger(val) && val >= 0 && val <= 16383
      ? null
      : `Column "v14[${idx}]" must be an integer between 0 and 16383.`,
  );
  if (!v14Res.ok) return v14Res;
  const hhRes = validateNullableMidiArray(raw.hh, 'hh', len);
  if (!hhRes.ok) return hhRes;

  return {
    ok: true,
    value: {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: raw.id,
      createdAt: raw.createdAt,
      title: raw.title,
      kitProfileId: raw.kitProfileId,
      clockMode: raw.clockMode,
      timeSignature: [raw.timeSignature[0], raw.timeSignature[1]],
      subdivisionOverride: raw.subdivisionOverride,
      ...(typeof raw.beatOffset === 'number' && raw.beatOffset !== 0
        ? { beatOffset: raw.beatOffset }
        : {}),
      ...(trackRef ? { trackRef } : {}),
      t: tRes.value,
      b: bRes.value,
      bpm: bpmRes.value,
      n: nRes.value,
      v7: v7Res.value,
      v14: v14Res.value,
      hh: hhRes.value,
    },
  };
}

export function exportTakeToJson(take: StoredTake): string {
  return JSON.stringify(take, null, 2);
}

export function exportTakesBundleToJson(takes: readonly StoredTake[]): string {
  const bundle: TakesExportBundleV1 = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    takes,
  };
  return JSON.stringify(bundle, null, 2);
}

export function importTakesFromJson(jsonText: string): ValidationResult<StoredTake[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let candidates: unknown[];
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { ok: false, error: 'JSON array contains no takes.' };
    }
    candidates = parsed;
  } else if (isPlainObject(parsed) && 'takes' in parsed) {
    if (parsed.schemaVersion !== SESSION_SCHEMA_VERSION) {
      return {
        ok: false,
        error: `Unsupported bundle schemaVersion: ${String(parsed.schemaVersion)} (expected ${SESSION_SCHEMA_VERSION}).`,
      };
    }
    if (!Array.isArray(parsed.takes) || parsed.takes.length === 0) {
      return { ok: false, error: 'Export bundle "takes" must be a non-empty array.' };
    }
    candidates = parsed.takes;
  } else {
    candidates = [parsed];
  }

  const takes: StoredTake[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const validated = validateStoredTake(candidates[i]);
    if (!validated.ok) {
      return {
        ok: false,
        error: candidates.length > 1 ? `Take #${i + 1}: ${validated.error}` : validated.error,
      };
    }
    takes.push(validated.value);
  }

  return { ok: true, value: takes };
}

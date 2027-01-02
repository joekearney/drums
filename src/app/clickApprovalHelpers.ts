import type {
  BackingTrackStemMix,
  BeatMapAnchor,
  BeatMapFlagKind,
  BeatMapFlagReviewStatus,
  BeatMapFlagSeverity,
  BeatMapFlaggedRegion,
  BeatMapMeterOverride,
} from '../core/clock';

export type AuditionPreset = 'orig' | 'drumless' | 'drums';
export type WaveformToolMode = 'seek' | 'loop' | 'pin';

export interface ViewWindow {
  readonly startSec: number;
  readonly endSec: number;
}

const TAP_RESET_GAP_MS = 2500;
const MIN_TAPS = 4;

/**
 * Compute median BPM from recent tap timestamps.
 * Resets automatically after pauses longer than 2.5 s and requires at least 4 taps.
 */
export function computeTapBpm(tapTimestampsMs: readonly number[]): number | null {
  if (tapTimestampsMs.length < MIN_TAPS) {
    return null;
  }
  const recent: number[] = [tapTimestampsMs[tapTimestampsMs.length - 1]!];
  for (let i = tapTimestampsMs.length - 2; i >= 0; i -= 1) {
    const prev = tapTimestampsMs[i]!;
    const cur = recent[recent.length - 1]!;
    if (cur - prev > TAP_RESET_GAP_MS) {
      break;
    }
    if (cur > prev) {
      recent.push(prev);
    }
  }
  recent.reverse();
  if (recent.length < MIN_TAPS) {
    return null;
  }
  const intervalsMs: number[] = [];
  for (let i = 1; i < recent.length; i += 1) {
    const dt = recent[i]! - recent[i - 1]!;
    if (dt >= 200 && dt <= 1600) {
      intervalsMs.push(dt);
    }
  }
  if (intervalsMs.length < MIN_TAPS - 1) {
    return null;
  }
  intervalsMs.sort((a, b) => a - b);
  const mid = Math.floor(intervalsMs.length / 2);
  const medianMs =
    intervalsMs.length % 2 === 1
      ? intervalsMs[mid]!
      : (intervalsMs[mid - 1]! + intervalsMs[mid]!) / 2;
  const bpm = 60_000 / medianMs;
  if (!Number.isFinite(bpm)) {
    return null;
  }
  return Math.round(Math.max(40, Math.min(240, bpm)) * 10) / 10;
}

/**
 * Map internal BeatMap flag kind identifiers to concise, drummer-friendly labels.
 */
export function formatFlagKindLabel(kind: BeatMapFlagKind): string {
  switch (kind) {
    case 'intro_silence':
      return 'Intro silence';
    case 'trailing_silence':
      return 'Outro silence';
    case 'octave_ambiguity':
      return 'Half / double-time?';
    case 'low_confidence':
      return 'Quiet / dropout';
    case 'tempo_jump':
      return 'Tempo jump';
    case 'downbeat_uncertainty':
      return 'Beat 1 drift';
    case 'phase_mismatch':
      return 'Grid off-beat';
    case 'tempo_change':
      return 'Tempo shift';
    case 'user_note':
      return 'Custom flag';
  }
}

/**
 * Format a numeric meter value using `/8` for compound/odd eighth-note meters (`6, 7, 12`).
 */
export function formatMeterLabel(meter: number): string {
  const safe = Math.max(1, Math.round(meter));
  return safe === 6 || safe === 7 || safe === 12 ? `${safe}/8` : `${safe}/4`;
}

/**
 * Format a `BeatMapMeterOverride` option label for the Meter dropdown.
 */
export function formatMeterOptionLabel(
  meter: BeatMapMeterOverride,
  detectedMeter: number,
): string {
  return meter === 'auto' ? `Auto (${formatMeterLabel(detectedMeter)})` : formatMeterLabel(meter);
}

/**
 * Mark a beat as Beat 1 (`isDownbeat: true`).
 * - `'replace'`: clears prior downbeat markers so the new Beat 1 propagates globally.
 * - `'add'`: keeps prior downbeat markers to introduce a mid-song Beat 1 reset.
 */
export function setBeatAsDownbeatAnchor(
  anchors: readonly BeatMapAnchor[],
  timeSec: number,
  beatIndex: number,
  mode: 'replace' | 'add',
  toleranceSec = 0.2,
): readonly BeatMapAnchor[] {
  const rounded = Math.round(Math.max(0, timeSec) * 10000) / 10000;
  const filtered = anchors.filter((a) => {
    if (mode === 'replace' && a.isDownbeat === true) return false;
    if (a.beatIndex !== undefined && a.beatIndex === beatIndex) return false;
    if (Math.abs(a.timeSec - rounded) <= toleranceSec) return false;
    return true;
  });
  return [...filtered, { timeSec: rounded, beatIndex, isDownbeat: true }].sort(
    (a, b) => a.timeSec - b.timeSec,
  );
}

/**
 * Return a flag's effective review status (legacy flags without `reviewStatus` are `'open'`).
 */
export function getFlagReviewStatus(flag: BeatMapFlaggedRegion): BeatMapFlagReviewStatus {
  return flag.reviewStatus ?? 'open';
}

/**
 * Return visible flags for the review strip.
 * When `showAllFlags` is true, returns all flags (including approved, dismissed, and Beat 1 flags).
 * Otherwise hides resolved flags, and hides `downbeat_uncertainty` while `accentDownbeat` is off.
 */
export function filterVisibleFlags(
  flags: readonly BeatMapFlaggedRegion[],
  accentDownbeat: boolean,
  showAllFlags: boolean,
): readonly BeatMapFlaggedRegion[] {
  if (showAllFlags) {
    return flags;
  }
  return flags.filter((f) => {
    if (getFlagReviewStatus(f) !== 'open') return false;
    if (!accentDownbeat && f.kind === 'downbeat_uncertainty') return false;
    return true;
  });
}

/**
 * Determines whether the collapsible Fine-tune drawer should auto-expand on initial load.
 */
export function hasWarningFlags(flags: readonly BeatMapFlaggedRegion[]): boolean {
  return flags.some(
    (f) =>
      getFlagReviewStatus(f) === 'open' &&
      f.kind !== 'downbeat_uncertainty' &&
      (f.severity === 'warning' || f.severity === 'critical'),
  );
}

/**
 * Set the review status of a flag by id without mutating the input array.
 */
export function setFlagReviewStatus(
  flags: readonly BeatMapFlaggedRegion[],
  flagId: string,
  status: BeatMapFlagReviewStatus,
): readonly BeatMapFlaggedRegion[] {
  return flags.map((f) => (f.id === flagId ? { ...f, reviewStatus: status } : f));
}

export interface AddUserFlagInput {
  readonly startSec: number;
  readonly endSec: number;
  readonly kind?: BeatMapFlagKind;
  readonly severity?: BeatMapFlagSeverity;
  readonly reason: string;
}

/**
 * Create and insert a user-authored flag sorted by `startSec`.
 */
export function addUserFlag(
  flags: readonly BeatMapFlaggedRegion[],
  input: AddUserFlagInput,
  durationSec: number,
): { readonly flags: readonly BeatMapFlaggedRegion[]; readonly created: BeatMapFlaggedRegion } | null {
  const range = normalizeLoopRangeSec(input.startSec, input.endSec, durationSec, 0.25);
  if (!range) return null;
  const kind: BeatMapFlagKind = input.kind ?? 'user_note';
  const severity: BeatMapFlagSeverity =
    input.severity ?? (kind === 'intro_silence' || kind === 'trailing_silence' ? 'info' : 'warning');
  const trimmed = input.reason.trim();
  const reason = trimmed.length > 0 ? trimmed : formatFlagKindLabel(kind);

  const existingIds = new Set(flags.map((f) => f.id));
  let suffix = flags.length + 1;
  let id = `user-${Date.now()}-${suffix}`;
  while (existingIds.has(id)) {
    suffix += 1;
    id = `user-${Date.now()}-${suffix}`;
  }

  const created: BeatMapFlaggedRegion = {
    id,
    kind,
    severity,
    startSec: Math.round(range.startSec * 1000) / 1000,
    endSec: Math.round(range.endSec * 1000) / 1000,
    reason,
    source: 'user',
    reviewStatus: 'open',
  };

  const next = [...flags, created].sort((a, b) => a.startSec - b.startSec);
  return { flags: next, created };
}

/**
 * Remove a flag by id without mutating the input array.
 */
export function deleteUserFlag(
  flags: readonly BeatMapFlaggedRegion[],
  flagId: string,
): readonly BeatMapFlaggedRegion[] {
  return flags.filter((f) => f.id !== flagId);
}

/**
 * Update a flag's start/end bounds (e.g. after resizing its loop handles) and mark `boundsEdited`.
 */
export function updateFlagBounds(
  flags: readonly BeatMapFlaggedRegion[],
  flagId: string,
  startSec: number,
  endSec: number,
  durationSec: number,
): readonly BeatMapFlaggedRegion[] {
  const range = normalizeLoopRangeSec(startSec, endSec, durationSec, 0.25);
  if (!range) return flags;
  const nextStart = Math.round(range.startSec * 1000) / 1000;
  const nextEnd = Math.round(range.endSec * 1000) / 1000;
  let found = false;
  const next = flags.map((f) => {
    if (f.id !== flagId) return f;
    found = true;
    return { ...f, startSec: nextStart, endSec: nextEnd, boundsEdited: true };
  });
  return found ? next.sort((a, b) => a.startSec - b.startSec) : flags;
}

/**
 * Preserve user-authored flags, review decisions, and edited bounds across BeatMap re-solves.
 * Auto flags match by same `kind` with overlapping intervals or `startSec` within 2.0 s.
 */
export function mergeFlagAnnotations(
  prevFlags: readonly BeatMapFlaggedRegion[],
  resolvedFlags: readonly BeatMapFlaggedRegion[],
): readonly BeatMapFlaggedRegion[] {
  const preservedUserFlags = prevFlags.filter((f) => f.source === 'user');
  const prevAutoFlags = prevFlags.filter((f) => f.source !== 'user');

  const mergedAuto = resolvedFlags.map((rf) => {
    const match = prevAutoFlags.find((pf) => {
      if (pf.kind !== rf.kind) return false;
      const overlaps = pf.startSec <= rf.endSec && rf.startSec <= pf.endSec;
      const closeStart = Math.abs(pf.startSec - rf.startSec) <= 2.0;
      return overlaps || closeStart;
    });
    if (!match) return rf;
    let next = rf;
    if (match.reviewStatus) {
      next = { ...next, reviewStatus: match.reviewStatus };
    }
    if (match.boundsEdited) {
      next = {
        ...next,
        startSec: match.startSec,
        endSec: match.endSec,
        boundsEdited: true,
      };
    }
    return next;
  });

  return [...mergedAuto, ...preservedUserFlags].sort((a, b) => a.startSec - b.startSec);
}

/**
 * Insert or move a dragged beat anchor, replacing any existing anchor for the same
 * beat index or within `toleranceSec` of `origTimeSec` or `0.15 s` of `newTimeSec`.
 */
export function upsertDraggedBeatAnchor(
  anchors: readonly BeatMapAnchor[],
  origTimeSec: number,
  newTimeSec: number,
  beatIndex: number,
  toleranceSec = 0.2,
): readonly BeatMapAnchor[] {
  const roundedNew = Math.round(Math.max(0, newTimeSec) * 10000) / 10000;
  const filtered = anchors.filter((a) => {
    if (a.beatIndex !== undefined && a.beatIndex === beatIndex) return false;
    if (Math.abs(a.timeSec - origTimeSec) <= toleranceSec) return false;
    if (Math.abs(a.timeSec - roundedNew) <= 0.15) return false;
    return true;
  });
  return [...filtered, { timeSec: roundedNew, beatIndex }].sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Compute padded zoom window centered on a flagged region.
 */
export function computeFlagZoomWindow(
  flag: BeatMapFlaggedRegion,
  durationSec: number,
): ViewWindow {
  const safeDur = Math.max(1, durationSec);
  const span = Math.max(0.5, flag.endSec - flag.startSec);
  const pad = Math.max(8, span * 0.35);
  const startSec = Math.max(0, flag.startSec - pad);
  const endSec = Math.min(safeDur, flag.endSec + pad);
  if (endSec <= startSec + 1) {
    return { startSec: 0, endSec: safeDur };
  }
  return { startSec, endSec };
}

/**
 * Clamp a waveform viewport window to `[0, durationSec]` respecting `minSpanSec`.
 */
export function clampViewWindow(
  startSec: number,
  endSec: number,
  durationSec: number,
  minSpanSec = 8,
): ViewWindow {
  const safeDur = Math.max(1, durationSec);
  const effectiveMin = Math.min(safeDur, Math.max(1, minSpanSec));
  let span = Math.max(effectiveMin, Math.min(safeDur, endSec - startSec));
  let start = startSec;
  if (!Number.isFinite(start) || !Number.isFinite(span)) {
    return { startSec: 0, endSec: safeDur };
  }
  if (start < 0) start = 0;
  if (start + span > safeDur) {
    start = Math.max(0, safeDur - span);
  }
  span = Math.min(span, safeDur - start);
  return { startSec: start, endSec: start + span };
}

/**
 * Zoom a waveform viewport window around `anchorSec` while keeping `anchorSec`
 * at its relative horizontal position within the viewport.
 */
export function zoomViewWindow(
  current: ViewWindow,
  anchorSec: number,
  factor: number,
  durationSec: number,
  minSpanSec = 2,
): ViewWindow {
  const safeDur = Math.max(1, durationSec);
  const span = Math.max(0.1, current.endSec - current.startSec);
  const effectiveMin = Math.min(safeDur, Math.max(0.5, minSpanSec));
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const nextSpan = Math.max(effectiveMin, Math.min(safeDur, span * safeFactor));
  const frac = Math.max(0, Math.min(1, (anchorSec - current.startSec) / span));
  const nextStart = anchorSec - frac * nextSpan;
  return clampViewWindow(nextStart, nextStart + nextSpan, safeDur, effectiveMin);
}

/**
 * Shift a waveform viewport window by `deltaSec` while keeping its span strictly constant.
 */
export function panViewWindow(
  current: ViewWindow,
  deltaSec: number,
  durationSec: number,
): ViewWindow {
  const safeDur = Math.max(1, durationSec);
  const span = Math.min(safeDur, Math.max(0.5, current.endSec - current.startSec));
  const safeDelta = Number.isFinite(deltaSec) ? deltaSec : 0;
  const maxStart = Math.max(0, safeDur - span);
  const startSec = Math.max(0, Math.min(maxStart, current.startSec + safeDelta));
  return { startSec, endSec: startSec + span };
}

/**
 * Order and clamp a dragged loop selection to `[0, durationSec]`, rejecting spans below `minSpanSec`.
 */
export function normalizeLoopRangeSec(
  aSec: number,
  bSec: number,
  durationSec: number,
  minSpanSec = 0.5,
): { readonly startSec: number; readonly endSec: number } | null {
  const safeDur = Math.max(0, durationSec);
  if (!Number.isFinite(aSec) || !Number.isFinite(bSec)) {
    return null;
  }
  const ca = Math.max(0, Math.min(safeDur, aSec));
  const cb = Math.max(0, Math.min(safeDur, bSec));
  const startSec = Math.min(ca, cb);
  const endSec = Math.max(ca, cb);
  if (endSec - startSec < minSpanSec) {
    return null;
  }
  return { startSec, endSec };
}

/**
 * Toggle an anchor pin near `timeSec`: removes existing pin within `toleranceSec`
 * or adds a new sorted pin.
 */
export function toggleAnchorList(
  anchors: readonly BeatMapAnchor[],
  timeSec: number,
  toleranceSec: number,
): { readonly anchors: readonly BeatMapAnchor[]; readonly action: 'added' | 'removed' } {
  const safeT = Math.max(0, timeSec);
  const idx = anchors.findIndex((a) => Math.abs(a.timeSec - safeT) <= toleranceSec);
  if (idx >= 0) {
    return {
      anchors: anchors.filter((_, i) => i !== idx),
      action: 'removed',
    };
  }
  const next = [...anchors, { timeSec: Math.round(safeT * 10000) / 10000 }].sort(
    (a, b) => a.timeSec - b.timeSec,
  );
  return { anchors: next, action: 'added' };
}

/**
 * Remove the nearest anchor within `toleranceSec` (used by right-click delete).
 */
export function deleteAnchorNear(
  anchors: readonly BeatMapAnchor[],
  timeSec: number,
  toleranceSec: number,
): { readonly anchors: readonly BeatMapAnchor[]; readonly removed: boolean } {
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < anchors.length; i += 1) {
    const d = Math.abs(anchors[i]!.timeSec - timeSec);
    if (d <= toleranceSec && d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) {
    return { anchors, removed: false };
  }
  return {
    anchors: anchors.filter((_, i) => i !== bestIdx),
    removed: true,
  };
}

/**
 * Quick A/B audition preset mix.
 */
export function computeAuditionPresetMix(
  preset: AuditionPreset,
  clickLevel: number,
): BackingTrackStemMix {
  const click = Math.max(0, Math.min(1.25, clickLevel));
  switch (preset) {
    case 'orig':
      return { original: 1, noDrums: 0, drums: 0, click };
    case 'drumless':
      return { original: 0, noDrums: 1, drums: 0, click };
    case 'drums':
      return { original: 0, noDrums: 0, drums: 1, click };
  }
}

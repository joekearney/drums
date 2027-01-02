import { describe, expect, it } from 'vitest';
import type { BeatMapFlaggedRegion } from '../core/clock';
import {
  addUserFlag,
  clampViewWindow,
  computeAuditionPresetMix,
  computeFlagZoomWindow,
  computeTapBpm,
  deleteAnchorNear,
  deleteUserFlag,
  filterVisibleFlags,
  formatFlagKindLabel,
  formatMeterLabel,
  formatMeterOptionLabel,
  getFlagReviewStatus,
  hasWarningFlags,
  mergeFlagAnnotations,
  normalizeLoopRangeSec,
  panViewWindow,
  setBeatAsDownbeatAnchor,
  setFlagReviewStatus,
  toggleAnchorList,
  updateFlagBounds,
  upsertDraggedBeatAnchor,
  zoomViewWindow,
} from './clickApprovalHelpers';

const SAMPLE_FLAGS: readonly BeatMapFlaggedRegion[] = [
  {
    id: 'f1',
    kind: 'intro_silence',
    severity: 'info',
    startSec: 0,
    endSec: 12,
    reason: 'Intro silence',
  },
  {
    id: 'f2',
    kind: 'downbeat_uncertainty',
    severity: 'warning',
    startSec: 120,
    endSec: 145,
    reason: 'Ambiguous Beat 1',
  },
  {
    id: 'f3',
    kind: 'tempo_change',
    severity: 'warning',
    startSec: 200,
    endSec: 240,
    reason: 'Drum solo drift',
  },
];

describe('clickApprovalHelpers', () => {
  it('computes median Tap BPM from >= 4 recent taps and resets after pauses', () => {
    expect(computeTapBpm([])).toBeNull();
    expect(computeTapBpm([0, 500, 1000])).toBeNull();
    expect(computeTapBpm([0, 500, 1000, 1500])).toBe(120);
    // Pause of 5 s before a new 100 BPM (600 ms) run should ignore earlier taps.
    expect(computeTapBpm([0, 500, 1000, 6000, 6600, 7200, 7800])).toBe(100);
    // Outlier tap shouldn't break median.
    expect(computeTapBpm([0, 500, 1000, 1500, 2200, 2700])).toBe(120);
  });

  it('filters resolved and downbeat_uncertainty flags unless Show all is enabled', () => {
    expect(filterVisibleFlags(SAMPLE_FLAGS, false, false).map((f) => f.id)).toEqual(['f1', 'f3']);
    expect(filterVisibleFlags(SAMPLE_FLAGS, true, false).map((f) => f.id)).toEqual([
      'f1',
      'f2',
      'f3',
    ]);
    expect(filterVisibleFlags(SAMPLE_FLAGS, false, true).map((f) => f.id)).toEqual([
      'f1',
      'f2',
      'f3',
    ]);

    const mixed: readonly BeatMapFlaggedRegion[] = [
      ...SAMPLE_FLAGS,
      {
        id: 'f4',
        kind: 'tempo_jump',
        severity: 'warning',
        startSec: 250,
        endSec: 260,
        reason: 'Checked',
        reviewStatus: 'approved',
      },
      {
        id: 'f5',
        kind: 'low_confidence',
        severity: 'warning',
        startSec: 270,
        endSec: 280,
        reason: 'False positive',
        reviewStatus: 'dismissed',
      },
    ];
    expect(filterVisibleFlags(mixed, false, false).map((f) => f.id)).toEqual(['f1', 'f3']);
    expect(filterVisibleFlags(mixed, false, true).map((f) => f.id)).toEqual([
      'f1',
      'f2',
      'f3',
      'f4',
      'f5',
    ]);
  });

  it('auto-expands Fine-tune drawer only for open non-downbeat warning/critical flags', () => {
    expect(hasWarningFlags([SAMPLE_FLAGS[0]!, SAMPLE_FLAGS[1]!])).toBe(false);
    expect(hasWarningFlags(SAMPLE_FLAGS)).toBe(true);
    const resolved = setFlagReviewStatus(SAMPLE_FLAGS, 'f3', 'approved');
    expect(hasWarningFlags(resolved)).toBe(false);
    expect(getFlagReviewStatus(resolved[2]!)).toBe('approved');
    expect(getFlagReviewStatus(resolved[0]!)).toBe('open');
  });

  it('adds, deletes, and merges user flags and review statuses across re-solves', () => {
    expect(addUserFlag([], { startSec: 10, endSec: 10.1, reason: 'Too short' }, 120)).toBeNull();
    const added = addUserFlag(
      SAMPLE_FLAGS,
      { startSec: 90, endSec: 75, reason: '  Bridge drags slightly  ' },
      300,
    );
    expect(added).not.toBeNull();
    expect(added!.created.startSec).toBe(75);
    expect(added!.created.endSec).toBe(90);
    expect(added!.created.kind).toBe('user_note');
    expect(added!.created.severity).toBe('warning');
    expect(added!.created.source).toBe('user');
    expect(added!.created.reviewStatus).toBe('open');
    expect(added!.created.reason).toBe('Bridge drags slightly');
    // Sorted by startSec.
    expect(added!.flags.map((f) => f.id)).toEqual(['f1', added!.created.id, 'f2', 'f3']);

    // Default reason falls back to label.
    const addedDefault = addUserFlag(
      [],
      { startSec: 5, endSec: 8, kind: 'intro_silence', reason: '   ' },
      120,
    );
    expect(addedDefault!.created.severity).toBe('info');
    expect(addedDefault!.created.reason).toBe('Intro silence');

    const withReview = setFlagReviewStatus(added!.flags, 'f3', 'dismissed');
    const resolvedFresh: readonly BeatMapFlaggedRegion[] = [
      {
        id: 'new-f3',
        kind: 'tempo_change',
        severity: 'warning',
        startSec: 201.2,
        endSec: 239,
        reason: 'Recomputed solo drift',
      },
      {
        id: 'new-f9',
        kind: 'low_confidence',
        severity: 'warning',
        startSec: 50,
        endSec: 60,
        reason: 'Quiet breakdown',
      },
    ];
    const merged = mergeFlagAnnotations(withReview, resolvedFresh);
    expect(merged.map((f) => f.id)).toEqual(['new-f9', added!.created.id, 'new-f3']);
    expect(merged[1]!.source).toBe('user');
    expect(merged[2]!.reviewStatus).toBe('dismissed');

    expect(deleteUserFlag(merged, added!.created.id).map((f) => f.id)).toEqual([
      'new-f9',
      'new-f3',
    ]);
  });

  it('updates flag bounds and preserves edited bounds across re-solves', () => {
    // Reject invalid tiny range — returns original reference unchanged.
    expect(updateFlagBounds(SAMPLE_FLAGS, 'f3', 200, 200.1, 300)).toBe(SAMPLE_FLAGS);
    // Resize f3 earlier so sorting order shifts ahead of f2.
    const resized = updateFlagBounds(SAMPLE_FLAGS, 'f3', 110.5, 95.25, 300);
    expect(resized.map((f) => f.id)).toEqual(['f1', 'f3', 'f2']);
    expect(resized[1]!.startSec).toBe(95.25);
    expect(resized[1]!.endSec).toBe(110.5);
    expect(resized[1]!.boundsEdited).toBe(true);

    const resolvedFresh: readonly BeatMapFlaggedRegion[] = [
      {
        id: 'fresh-f3',
        kind: 'tempo_change',
        severity: 'warning',
        startSec: 96,
        endSec: 120,
        reason: 'Recomputed',
      },
    ];
    const merged = mergeFlagAnnotations(resized, resolvedFresh);
    expect(merged[0]!.id).toBe('fresh-f3');
    expect(merged[0]!.startSec).toBe(95.25);
    expect(merged[0]!.endSec).toBe(110.5);
    expect(merged[0]!.boundsEdited).toBe(true);
  });

  it('upserts dragged beat anchors, replacing matching or nearby anchors sorted by time', () => {
    const initial = upsertDraggedBeatAnchor([], 10.0, 10.18, 20);
    expect(initial).toEqual([{ timeSec: 10.18, beatIndex: 20 }]);

    // Move same beatIndex again and also keep another anchor further away.
    const withSecond = upsertDraggedBeatAnchor(initial, 20.0, 20.05, 40);
    expect(withSecond).toEqual([
      { timeSec: 10.18, beatIndex: 20 },
      { timeSec: 20.05, beatIndex: 40 },
    ]);

    const moved = upsertDraggedBeatAnchor(withSecond, 10.18, 9.85, 20);
    expect(moved).toEqual([
      { timeSec: 9.85, beatIndex: 20 },
      { timeSec: 20.05, beatIndex: 40 },
    ]);

    // Deduplicate anchor within 0.15 s of newTimeSec even with different beatIndex.
    const dedup = upsertDraggedBeatAnchor(moved, 9.75, 9.9, 19);
    expect(dedup).toEqual([
      { timeSec: 9.9, beatIndex: 19 },
      { timeSec: 20.05, beatIndex: 40 },
    ]);
  });

  it('formats meter labels with /8 for compound meters 6, 7, and 12', () => {
    expect(formatMeterLabel(2)).toBe('2/4');
    expect(formatMeterLabel(3)).toBe('3/4');
    expect(formatMeterLabel(4)).toBe('4/4');
    expect(formatMeterLabel(5)).toBe('5/4');
    expect(formatMeterLabel(6)).toBe('6/8');
    expect(formatMeterLabel(7)).toBe('7/8');
    expect(formatMeterLabel(12)).toBe('12/8');
    expect(formatMeterOptionLabel('auto', 6)).toBe('Auto (6/8)');
    expect(formatMeterOptionLabel('auto', 4)).toBe('Auto (4/4)');
    expect(formatMeterOptionLabel(12, 4)).toBe('12/8');
    expect(formatMeterOptionLabel(3, 4)).toBe('3/4');
  });

  it('sets Beat 1 downbeat anchors in replace and add (mid-song reset) modes', () => {
    const base = [
      { timeSec: 5.0, beatIndex: 8, isDownbeat: true },
      { timeSec: 10.0, beatIndex: 18 },
    ];
    // Replace removes prior downbeat marker while preserving timing-only pin.
    const replaced = setBeatAsDownbeatAnchor(base, 6.0, 10, 'replace');
    expect(replaced).toEqual([
      { timeSec: 6.0, beatIndex: 10, isDownbeat: true },
      { timeSec: 10.0, beatIndex: 18 },
    ]);
    // Add keeps prior downbeat marker for a mid-song Beat 1 reset.
    const added = setBeatAsDownbeatAnchor(replaced, 14.0, 26, 'add');
    expect(added).toEqual([
      { timeSec: 6.0, beatIndex: 10, isDownbeat: true },
      { timeSec: 10.0, beatIndex: 18 },
      { timeSec: 14.0, beatIndex: 26, isDownbeat: true },
    ]);
    // Upgrading an existing timing-only pin near 10.0 replaces it cleanly.
    const upgraded = setBeatAsDownbeatAnchor(added, 10.05, 18, 'add');
    expect(upgraded).toEqual([
      { timeSec: 6.0, beatIndex: 10, isDownbeat: true },
      { timeSec: 10.05, beatIndex: 18, isDownbeat: true },
      { timeSec: 14.0, beatIndex: 26, isDownbeat: true },
    ]);
  });

  it('computes padded zoom windows and clamps safely to duration', () => {
    const win = computeFlagZoomWindow(SAMPLE_FLAGS[2]!, 300);
    expect(win.startSec).toBeLessThan(200);
    expect(win.endSec).toBeGreaterThan(240);
    expect(win.endSec).toBeLessThanOrEqual(300);

    expect(clampViewWindow(-10, 5, 100, 10)).toEqual({ startSec: 0, endSec: 15 });
    expect(clampViewWindow(95, 120, 100, 10)).toEqual({ startSec: 75, endSec: 100 });
  });

  it('zooms view window around the cursor anchor and clamps to minSpan and duration', () => {
    const startWin = { startSec: 20, endSec: 60 };
    // Anchor at 30 s is 25% from the left edge of the 40 s window.
    const zoomedIn = zoomViewWindow(startWin, 30, 0.5, 200, 2);
    expect(zoomedIn.endSec - zoomedIn.startSec).toBeCloseTo(20, 6);
    expect((30 - zoomedIn.startSec) / (zoomedIn.endSec - zoomedIn.startSec)).toBeCloseTo(0.25, 6);

    // Clamp at minSpanSec = 2 s.
    const tiny = zoomViewWindow({ startSec: 50, endSec: 54 }, 52, 0.1, 200, 2);
    expect(tiny.endSec - tiny.startSec).toBeCloseTo(2, 6);

    // Clamp at full duration.
    const full = zoomViewWindow({ startSec: 10, endSec: 80 }, 40, 10, 100, 2);
    expect(full).toEqual({ startSec: 0, endSec: 100 });
  });

  it('pans view window while preserving span at both boundaries', () => {
    expect(panViewWindow({ startSec: 20, endSec: 50 }, 15, 100)).toEqual({
      startSec: 35,
      endSec: 65,
    });
    expect(panViewWindow({ startSec: 20, endSec: 50 }, -50, 100)).toEqual({
      startSec: 0,
      endSec: 30,
    });
    expect(panViewWindow({ startSec: 20, endSec: 50 }, 80, 100)).toEqual({
      startSec: 70,
      endSec: 100,
    });
  });

  it('normalizes dragged loop ranges, clamping bounds and rejecting tiny spans', () => {
    // Reversed drag ordering.
    expect(normalizeLoopRangeSec(42.5, 30.2, 120)).toEqual({ startSec: 30.2, endSec: 42.5 });
    // Clamped to [0, durationSec].
    expect(normalizeLoopRangeSec(-5, 150, 120)).toEqual({ startSec: 0, endSec: 120 });
    // Rejected below default 0.5 s minimum span.
    expect(normalizeLoopRangeSec(10, 10.3, 120)).toBeNull();
    // Accepted at exact minimum span.
    expect(normalizeLoopRangeSec(10, 10.5, 120)).toEqual({ startSec: 10, endSec: 10.5 });
  });

  it('toggles and deletes pinned anchors with tolerance sorting', () => {
    const added1 = toggleAnchorList([], 20.5, 0.5);
    expect(added1.action).toBe('added');
    const added2 = toggleAnchorList(added1.anchors, 10.2, 0.5);
    expect(added2.anchors.map((a) => a.timeSec)).toEqual([10.2, 20.5]);

    const removed = toggleAnchorList(added2.anchors, 20.7, 0.5);
    expect(removed.action).toBe('removed');
    expect(removed.anchors.map((a) => a.timeSec)).toEqual([10.2]);

    const del = deleteAnchorNear(added2.anchors, 10.4, 0.5);
    expect(del.removed).toBe(true);
    expect(del.anchors.map((a) => a.timeSec)).toEqual([20.5]);

    const miss = deleteAnchorNear(added2.anchors, 50, 0.5);
    expect(miss.removed).toBe(false);
  });

  it('maps flag kinds to drummer-friendly labels', () => {
    expect(formatFlagKindLabel('intro_silence')).toBe('Intro silence');
    expect(formatFlagKindLabel('trailing_silence')).toBe('Outro silence');
    expect(formatFlagKindLabel('octave_ambiguity')).toBe('Half / double-time?');
    expect(formatFlagKindLabel('low_confidence')).toBe('Quiet / dropout');
    expect(formatFlagKindLabel('tempo_jump')).toBe('Tempo jump');
    expect(formatFlagKindLabel('downbeat_uncertainty')).toBe('Beat 1 drift');
    expect(formatFlagKindLabel('phase_mismatch')).toBe('Grid off-beat');
    expect(formatFlagKindLabel('tempo_change')).toBe('Tempo shift');
    expect(formatFlagKindLabel('user_note')).toBe('Custom flag');
  });

  it('builds audition preset stem mixes cleanly', () => {
    expect(computeAuditionPresetMix('orig', 0.8)).toEqual({
      original: 1,
      noDrums: 0,
      drums: 0,
      click: 0.8,
    });
    expect(computeAuditionPresetMix('drumless', 0.7)).toEqual({
      original: 0,
      noDrums: 1,
      drums: 0,
      click: 0.7,
    });
    expect(computeAuditionPresetMix('drums', 0.9)).toEqual({
      original: 0,
      noDrums: 0,
      drums: 1,
      click: 0.9,
    });
  });
});

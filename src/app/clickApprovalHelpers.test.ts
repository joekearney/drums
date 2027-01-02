import { describe, expect, it } from 'vitest';
import type { BeatMapFlaggedRegion } from '../core/clock';
import {
  clampViewWindow,
  computeAuditionPresetMix,
  computeFlagZoomWindow,
  computeTapBpm,
  deleteAnchorNear,
  filterVisibleFlags,
  formatFlagKindLabel,
  hasWarningFlags,
  normalizeLoopRangeSec,
  panViewWindow,
  toggleAnchorList,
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

  it('filters downbeat_uncertainty flags when Accent Beat 1 is off', () => {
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
  });

  it('auto-expands Adjust drawer only for non-downbeat warning/critical flags', () => {
    expect(hasWarningFlags([SAMPLE_FLAGS[0]!, SAMPLE_FLAGS[1]!])).toBe(false);
    expect(hasWarningFlags(SAMPLE_FLAGS)).toBe(true);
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

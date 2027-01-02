import { useEffect, useMemo, useRef, useState } from 'react';
import { BeatMapTimeline, type BeatMapV1 } from '../core/clock';
import {
  INSTRUMENT_GROUPS,
  getInstrumentGroup,
  resolveKitNote,
  type GroupInclusionOverrides,
  type InstrumentGroupId,
} from '../core/kit';
import { midiNoteName } from '../core/midi';
import { transcribeTakeToBars } from '../core/notation';
import {
  decodeColumnsToRawHits,
  isDemoTakeId,
  summarizeTake,
  type StoredTake,
  type UpdateTakeMetaPatch,
} from '../core/storage';
import {
  TIMING_TARGET_PRESETS,
  analyzeDynamicsHits,
  analyzeTimingHits,
  applyBeatOffset,
  classifyTimingZone,
  computeChartRangeMs,
  computeDriftCompensation,
  computeGrooveFillDiagnostics,
  computeGroupBreakdowns,
  computeMusicalBoundaries,
  computePctWithinMs,
  detectBarAlignment,
  detectSubdivision,
  detectWrapAround,
  getSubdivisionLabel,
  getTimingTargetPreset,
  quantizeHits,
  unwrapQuantizedHits,
  type NoteTerminology,
  type RawBeatHit,
  type SubdivisionGrid,
  type SubdivisionMode,
  type TimingTargetPresetId,
  type VelocityHistogramColorMode,
} from '../core/timing';
import type { MidiSessionState } from '../app/useMidiSession';
import { DriftTimelineSvg, TimingHistogramSvg, VelocityHistogramSvg } from './charts';
import { NotationStrip, type NotationColorMode } from './notation';
import { OutlierInspector } from './OutlierInspector';
import styles from './PostTakeAnalysisPanel.module.css';

export interface PostTakeAnalysisPanelProps {
  readonly take: StoredTake;
  readonly midi: MidiSessionState;
  readonly terminology: NoteTerminology;
  readonly targetPreset?: TimingTargetPresetId;
  readonly onChangeTargetPreset?: (preset: TimingTargetPresetId) => void;
  readonly adaptivePlacement?: boolean;
  readonly onChangeAdaptivePlacement?: (enabled: boolean) => void;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly analysisTab?: 'timing' | 'dynamics';
  readonly onChangeAnalysisTab?: (tab: 'timing' | 'dynamics') => void;
  readonly selectedBarIndex?: number | null;
  readonly onSelectBarIndex?: (barIndex: number | null) => void;
  readonly onUpdateMeta: (id: string, patch: UpdateTakeMetaPatch) => Promise<StoredTake | null>;
  readonly onExportTake: (take: StoredTake) => void;
  readonly onDeleteTake: (id: string) => Promise<void>;
  readonly onSimulateTake?: (take: StoredTake) => void;
  readonly canSimulate?: boolean;
  readonly simulateDisabledReason?: string | null;
  readonly resolveBeatMap?: (trackId: string, revision?: number) => Promise<BeatMapV1 | null>;
}

const SUBDIV_OPTIONS: readonly SubdivisionMode[] = ['auto', 1, 2, 3, 4, 6];

function groupSwatchClass(groupId: InstrumentGroupId): string {
  switch (groupId) {
    case 'kick':
      return styles.swatchKick ?? '';
    case 'snare':
      return styles.swatchSnare ?? '';
    case 'hihat-stick':
      return styles.swatchHiHatStick ?? '';
    case 'hihat-foot':
      return styles.swatchHiHatFoot ?? '';
    case 'toms':
      return styles.swatchToms ?? '';
    case 'cymbals':
      return styles.swatchCymbals ?? '';
    case 'other':
      return styles.swatchOther ?? '';
  }
}

function formatSigned(value: number, suffix: string): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}${suffix}`;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export function PostTakeAnalysisPanel({
  take,
  midi,
  terminology,
  targetPreset = 'standard',
  onChangeTargetPreset,
  adaptivePlacement = true,
  onChangeAdaptivePlacement,
  minVelocity = 8,
  flamMaxGapMs = 45,
  analysisTab: controlledAnalysisTab,
  onChangeAnalysisTab,
  selectedBarIndex: controlledSelectedBarIndex,
  onSelectBarIndex,
  onUpdateMeta,
  onExportTake,
  onDeleteTake,
  onSimulateTake,
  canSimulate = true,
  simulateDisabledReason = null,
  resolveBeatMap,
}: PostTakeAnalysisPanelProps) {
  const [resolvedBeatMap, setResolvedBeatMap] = useState<BeatMapV1 | null>(null);
  const trackRef = take.trackRef;

  useEffect(() => {
    if (!trackRef || !resolveBeatMap) {
      setResolvedBeatMap(null);
      return;
    }
    let cancelled = false;
    void resolveBeatMap(trackRef.trackId, trackRef.beatMapRevision)
      .then((bm) => {
        if (!cancelled) setResolvedBeatMap(bm);
      })
      .catch(() => {
        if (!cancelled) setResolvedBeatMap(null);
      });
    return () => {
      cancelled = true;
    };
  }, [resolveBeatMap, trackRef]);

  const beatMapTimeline = useMemo(() => {
    if (!resolvedBeatMap || !trackRef) return null;
    return new BeatMapTimeline(resolvedBeatMap, trackRef.playbackRate);
  }, [resolvedBeatMap, trackRef]);
  const [internalAnalysisTab, setInternalAnalysisTab] = useState<'timing' | 'dynamics'>('timing');
  const [notationColorMode, setNotationColorMode] = useState<NotationColorMode>('timing');
  const [velocityColorMode, setVelocityColorMode] =
    useState<VelocityHistogramColorMode>('dynamic-layer');
  const [unit, setUnit] = useState<'ms' | 'pct'>('ms');
  const [histogramMode, setHistogramMode] = useState<'click' | 'compensated'>('click');
  const [titleDraft, setTitleDraft] = useState(take.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [internalSelectedBarIndex, setInternalSelectedBarIndex] = useState<number | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<InstrumentGroupId>>(new Set());
  const [localGroupOverrides, setLocalGroupOverrides] = useState<GroupInclusionOverrides>(
    midi.groupInclusionOverrides,
  );
  const inspectorRef = useRef<HTMLDivElement | null>(null);

  const isTabControlled = controlledAnalysisTab !== undefined;
  const analysisTab = isTabControlled ? controlledAnalysisTab : internalAnalysisTab;
  const setAnalysisTab = (next: 'timing' | 'dynamics') => {
    if (onChangeAnalysisTab) {
      onChangeAnalysisTab(next);
    }
    if (!isTabControlled) {
      setInternalAnalysisTab(next);
    }
  };

  const isBarControlled = onSelectBarIndex !== undefined;
  const selectedBarIndex = isBarControlled
    ? (controlledSelectedBarIndex ?? null)
    : internalSelectedBarIndex;
  const setSelectedBarIndex = (next: number | null) => {
    if (onSelectBarIndex) {
      onSelectBarIndex(next);
    } else {
      setInternalSelectedBarIndex(next);
    }
  };

  useEffect(() => {
    setTitleDraft(take.title);
    setConfirmDelete(false);
    setHistogramMode('click');
    if (!isBarControlled) {
      setInternalSelectedBarIndex(null);
    }
    setExpandedGroups(new Set());
  }, [isBarControlled, take.id, take.title]);

  const summary = useMemo(() => summarizeTake(take), [take]);
  const takeProfile = useMemo(
    () => midi.availableProfiles.find((p) => p.id === take.kitProfileId) ?? midi.activeProfile,
    [midi.activeProfile, midi.availableProfiles, take.kitProfileId],
  );

  const beatsPerBar = take.timeSignature[0];
  const subdivisionMode: SubdivisionMode = take.subdivisionOverride ?? 'auto';
  const beatOffset = take.beatOffset ?? 0;
  const preset = useMemo(() => getTimingTargetPreset(targetPreset), [targetPreset]);

  const {
    analysis,
    autoAlignment,
    boundaries,
    driftCompensation,
    groupBreakdowns,
    wrapReport,
    grooveFill,
    excludedCount,
    groupsPresentInTake,
    observedNoteMappings,
  } = useMemo(() => {
    const rawDecoded = decodeColumnsToRawHits(take);
    const includedUnshiftedHits: RawBeatHit[] = [];
    const present = new Set<InstrumentGroupId>();
    const mappingMap = new Map<
      number,
      {
        note: number;
        noteName: string;
        padLabel: string;
        groupLabel: string;
        count: number;
        isIncluded: boolean;
      }
    >();
    let excluded = 0;

    for (const hit of rawDecoded) {
      const resolved = resolveKitNote(
        takeProfile,
        hit.midiNote,
        midi.activeOverrides,
        localGroupOverrides,
      );
      present.add(resolved.group.id);
      const existingMap = mappingMap.get(hit.midiNote);
      if (existingMap) {
        existingMap.count += 1;
      } else {
        mappingMap.set(hit.midiNote, {
          note: hit.midiNote,
          noteName: midiNoteName(hit.midiNote),
          padLabel: resolved.articulation.label,
          groupLabel: resolved.group.label,
          count: 1,
          isIncluded: resolved.isIncluded,
        });
      }
      if (!resolved.isIncluded) {
        excluded += 1;
        continue;
      }
      includedUnshiftedHits.push({
        ...hit,
        groupId: resolved.group.id,
        padLabel: resolved.articulation.label,
        articulationId: resolved.articulation.id,
      });
    }

    const nextAutoAlignment = trackRef
      ? { beatOffset: 0, confidence: 'low' as const, reason: 'Aligned to backing track BeatMap' }
      : detectBarAlignment(includedUnshiftedHits, beatsPerBar);
    const includedHits = trackRef ? includedUnshiftedHits : applyBeatOffset(includedUnshiftedHits, beatOffset);
    const timeMap = beatMapTimeline ?? undefined;
    const meterMap = beatMapTimeline ?? undefined;

    const preliminary = detectSubdivision(includedHits, subdivisionMode, timeMap);
    const rawPrelimQuantized = quantizeHits(
      includedHits,
      preliminary.subdivision,
      beatsPerBar,
      preset.outlierThresholdMs,
      preset.outlierPctThreshold,
      timeMap,
      meterMap,
    );
    const prelimQuantized = adaptivePlacement
      ? unwrapQuantizedHits(rawPrelimQuantized, {
          beatsPerBar,
          outlierThresholdMs: preset.outlierThresholdMs,
          outlierPctThreshold: preset.outlierPctThreshold,
          minVelocity,
          flamMaxGapMs,
          timeMap,
          meterMap,
        })
      : rawPrelimQuantized;
    const absErrors = prelimQuantized.map((h) => Math.abs(h.errorMs));
    const { rangeMs, binWidthMs } = computeChartRangeMs(
      summary.medianBpm,
      preliminary.subdivision,
      absErrors,
    );

    const nextAnalysis = analyzeTimingHits(includedHits, {
      subdivisionMode,
      beatsPerBar,
      outlierThresholdMs: preset.outlierThresholdMs,
      outlierPctThreshold: preset.outlierPctThreshold,
      onTimeHalfWidthMs: preset.onTimeHalfWidthMs,
      onTimeHalfWidthPct: preset.onTimeHalfWidthPct,
      histogramRangeMs: rangeMs,
      histogramBinWidthMs: binWidthMs,
      adaptivePlacement,
      minVelocity,
      flamMaxGapMs,
      timeMap,
      meterMap,
    });

    const nextDriftCompensation = computeDriftCompensation(
      nextAnalysis.hits,
      nextAnalysis.driftByBar,
      {
        beatsPerBar,
        meterMap,
        outlierThresholdMs: preset.outlierThresholdMs,
        outlierPctThreshold: preset.outlierPctThreshold,
        onTimeHalfWidthMs: preset.onTimeHalfWidthMs,
        onTimeHalfWidthPct: preset.onTimeHalfWidthPct,
        pocketTargetMs: preset.pocketTargetMs,
        histogramRangeMs: nextAnalysis.histogramMs.range,
        histogramBinWidthMs: nextAnalysis.histogramMs.binWidth,
      },
    );

    const nextBoundaries = computeMusicalBoundaries(
      summary.medianBpm,
      nextAnalysis.detection.subdivision,
      nextAnalysis.histogramMs.range,
      terminology,
    );

    const nextGroups = computeGroupBreakdowns(nextAnalysis.hits, {
      histogramRangeMs: nextAnalysis.histogramMs.range,
      histogramBinWidthMs: nextAnalysis.histogramMs.binWidth,
      onTimeHalfWidthMs: preset.onTimeHalfWidthMs,
      onTimeHalfWidthPct: preset.onTimeHalfWidthPct,
    });

    const nextWrap = detectWrapAround(nextAnalysis.hits);
    const nextGrooveFill = computeGrooveFillDiagnostics(
      nextAnalysis.hits,
      nextGroups,
      nextAnalysis.driftByBar,
    );

    return {
      analysis: nextAnalysis,
      autoAlignment: nextAutoAlignment,
      boundaries: nextBoundaries,
      driftCompensation: nextDriftCompensation,
      groupBreakdowns: nextGroups,
      wrapReport: nextWrap,
      grooveFill: nextGrooveFill,
      excludedCount: excluded,
      groupsPresentInTake: present,
      observedNoteMappings: Array.from(mappingMap.values()).sort((a, b) => a.note - b.note),
    };
  }, [
    adaptivePlacement,
    beatMapTimeline,
    beatOffset,
    beatsPerBar,
    flamMaxGapMs,
    localGroupOverrides,
    midi.activeOverrides,
    minVelocity,
    preset,
    subdivisionMode,
    summary.medianBpm,
    take,
    takeProfile,
    terminology,
    trackRef,
  ]);

  const dynamics = useMemo(() => analyzeDynamicsHits(analysis.hits), [analysis.hits]);

  const { stats, detection } = analysis;

  const transcribedBars = useMemo(
    () =>
      transcribeTakeToBars(analysis.hits, {
        timeSignature: { numerator: take.timeSignature[0], denominator: take.timeSignature[1] },
        subdivision: detection.subdivision,
        wrapReport,
        driftTolerant: adaptivePlacement,
        onTimeHalfWidthMs: preset.onTimeHalfWidthMs,
        outlierThresholdMs: preset.outlierThresholdMs,
        outlierPctThreshold: preset.outlierPctThreshold,
        minVelocity,
        flamMaxGapMs,
        ...(beatMapTimeline
          ? {
              getTimeSignatureForBar: (barIdx: number) =>
                beatMapTimeline.getTimeSignatureForBar(barIdx),
              getBarStartBeat: (barIdx: number) => beatMapTimeline.getBarStartBeat(barIdx),
            }
          : {}),
      }),
    [
      adaptivePlacement,
      beatMapTimeline,
      analysis.hits,
      detection.subdivision,
      flamMaxGapMs,
      minVelocity,
      preset.onTimeHalfWidthMs,
      preset.outlierPctThreshold,
      preset.outlierThresholdMs,
      take.timeSignature,
      wrapReport,
    ],
  );
  const detectedLabel = getSubdivisionLabel(detection.subdivision, terminology);
  const unitSuffix = unit === 'pct' ? '%' : ' ms';
  const medianVal = unit === 'pct' ? stats.medianPctOfSubdivision : stats.medianMs;
  const meanVal = unit === 'pct' ? stats.meanPctOfSubdivision : stats.meanMs;
  const stdDevVal = unit === 'pct' ? stats.stdDevPctOfSubdivision : stats.stdDevMs;
  const iqrVal = unit === 'pct' ? stats.iqrPctOfSubdivision : stats.iqrMs;
  const medianZone =
    stats.count > 0
      ? classifyTimingZone(
          medianVal,
          unit === 'pct' ? preset.onTimeHalfWidthPct : preset.onTimeHalfWidthMs,
        )
      : null;
  const pocketPct = stats.count > 0 ? computePctWithinMs(analysis.hits, preset.pocketTargetMs) : 0;
  const medianToneClass =
    medianZone === 'early'
      ? styles.toneEarly
      : medianZone === 'late'
        ? styles.toneLate
        : medianZone === 'on-time'
          ? styles.toneOnTime
          : '';

  const fillBarIndices = useMemo(
    () => grooveFill.highDriftBars.filter((b) => b.isLikelyFill).map((b) => b.barIndex),
    [grooveFill.highDriftBars],
  );
  const canShowCompensated = driftCompensation.anchors.length >= 2;
  const activeHistogramMode = canShowCompensated ? histogramMode : 'click';

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed.length > 0 && trimmed !== take.title) {
      void onUpdateMeta(take.id, { title: trimmed });
    } else {
      setTitleDraft(take.title);
    }
  };

  const handleSetSubdivision = (mode: SubdivisionMode) => {
    const nextOverride: SubdivisionGrid | null = mode === 'auto' ? null : mode;
    void onUpdateMeta(take.id, { subdivisionOverride: nextOverride });
  };

  const handleSetBeatOffset = (nextOffset: number) => {
    setSelectedBarIndex(null);
    void onUpdateMeta(take.id, { beatOffset: nextOffset });
  };

  const toggleGroupExpand = (groupId: InstrumentGroupId) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const toggleLocalGroup = (groupId: InstrumentGroupId) => {
    setLocalGroupOverrides((prev) => {
      const meta = getInstrumentGroup(groupId);
      const current = prev[groupId] ?? meta.defaultIncluded;
      return { ...prev, [groupId]: !current };
    });
  };

  const jumpToInspectorBar = (barIndex: number) => {
    setSelectedBarIndex(barIndex);
    inspectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const bpmLabel =
    Math.round(summary.bpmMax) - Math.round(summary.bpmMin) >= 2
      ? `${Math.round(summary.bpmMin)}–${Math.round(summary.bpmMax)} bpm`
      : `${Math.round(summary.medianBpm)} bpm`;

  return (
    <div className={styles.panel}>
      {/* Header & Controls */}
      <section className={styles.headerCard} aria-label="Take header and analysis controls">
        <div className={styles.headerTop}>
          <input
            type="text"
            aria-label="Take title"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setTitleDraft(take.title);
                e.currentTarget.blur();
              }
            }}
            className={styles.titleInput}
          />
          <div className={styles.headerActions}>
            {onSimulateTake && (
              <button
                type="button"
                onClick={() => onSimulateTake(take)}
                disabled={!canSimulate}
                title={simulateDisabledReason ?? 'Replay this take live as simulated MIDI'}
                className={styles.actionBtn}
              >
                Simulate live
              </button>
            )}
            <button type="button" onClick={() => onExportTake(take)} className={styles.actionBtn}>
              Export JSON
            </button>
            {confirmDelete ? (
              <>
                <button
                  type="button"
                  onClick={() => void onDeleteTake(take.id)}
                  className={styles.dangerBtn}
                >
                  Confirm delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className={styles.actionBtn}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className={styles.dangerBtn}
              >
                Delete
              </button>
            )}
          </div>
        </div>

        <div className={styles.metaStrip}>
          <span>{isDemoTakeId(take.id) ? 'Demo' : formatDate(take.createdAt)}</span>
          <span>{formatDuration(summary.durationSec)}</span>
          <span>{bpmLabel}</span>
          <span>
            {take.timeSignature[0]}/{take.timeSignature[1]}
          </span>
          <span>
            {stats.count} included{excludedCount > 0 ? ` (${excludedCount} excluded)` : ''}
          </span>
          <span>{takeProfile.name}</span>
          {trackRef && (
            <span>
              <strong>{trackRef.trackTitle}</strong> · BeatMap rev {trackRef.beatMapRevision} (
              {trackRef.beatMapStatus.toUpperCase()}) · {trackRef.playbackRate}×
            </span>
          )}
        </div>

        <div className={styles.controlsBar}>
          <div className={styles.controlGroup}>
            <span className={styles.controlLabel}>View</span>
            <div className={styles.segmented} role="group" aria-label="Analysis view">
              <button
                type="button"
                aria-pressed={analysisTab === 'timing'}
                onClick={() => setAnalysisTab('timing')}
                className={`${styles.segBtn} ${analysisTab === 'timing' ? styles.segBtnActive : ''}`}
              >
                Timing
              </button>
              <button
                type="button"
                aria-pressed={analysisTab === 'dynamics'}
                onClick={() => setAnalysisTab('dynamics')}
                className={`${styles.segBtn} ${analysisTab === 'dynamics' ? styles.segBtnActive : ''}`}
              >
                Dynamics
              </button>
            </div>
          </div>

          {analysisTab === 'timing' && (
            <div className={styles.controlGroup}>
              <span className={styles.controlLabel}>Unit</span>
              <div className={styles.segmented} role="group" aria-label="Timing unit">
                <button
                  type="button"
                  aria-pressed={unit === 'ms'}
                  onClick={() => setUnit('ms')}
                  className={`${styles.segBtn} ${unit === 'ms' ? styles.segBtnActive : ''}`}
                >
                  ms
                </button>
                <button
                  type="button"
                  aria-pressed={unit === 'pct'}
                  onClick={() => setUnit('pct')}
                  className={`${styles.segBtn} ${unit === 'pct' ? styles.segBtnActive : ''}`}
                >
                  % of subdivision
                </button>
              </div>
            </div>
          )}

          {analysisTab === 'timing' && onChangeTargetPreset && (
            <div className={styles.controlGroup}>
              <span className={styles.controlLabel}>Level</span>
              <div className={styles.segmented} role="group" aria-label="Timing target level">
                {TIMING_TARGET_PRESETS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={targetPreset === opt.id}
                    onClick={() => onChangeTargetPreset(opt.id)}
                    title={opt.description}
                    className={`${styles.segBtn} ${
                      targetPreset === opt.id ? styles.segBtnActive : ''
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {analysisTab === 'timing' && onChangeAdaptivePlacement && (
            <div className={styles.controlGroup}>
              <span className={styles.controlLabel}>Placement</span>
              <div className={styles.segmented} role="group" aria-label="Beat placement mode">
                <button
                  type="button"
                  aria-pressed={adaptivePlacement}
                  onClick={() => onChangeAdaptivePlacement(true)}
                  title="Use neighbouring hits & chords to avoid snap-boundary wrap-around"
                  className={`${styles.segBtn} ${adaptivePlacement ? styles.segBtnActive : ''}`}
                >
                  Adaptive
                </button>
                <button
                  type="button"
                  aria-pressed={!adaptivePlacement}
                  onClick={() => onChangeAdaptivePlacement(false)}
                  title="Snap each hit independently to the nearest grid slot"
                  className={`${styles.segBtn} ${!adaptivePlacement ? styles.segBtnActive : ''}`}
                >
                  Raw
                </button>
              </div>
            </div>
          )}

          <div className={styles.controlGroup}>
            <span className={styles.controlLabel}>Grid</span>
            <div className={styles.pillWrap} role="group" aria-label="Subdivision override">
              {SUBDIV_OPTIONS.map((mode) => {
                const active = subdivisionMode === mode;
                const label =
                  mode === 'auto'
                    ? `Auto (${detectedLabel})`
                    : getSubdivisionLabel(mode, terminology);
                return (
                  <button
                    key={String(mode)}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSetSubdivision(mode)}
                    className={`${styles.pillBtn} ${active ? styles.pillBtnActive : ''}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {!trackRef && (
            <div className={styles.controlGroup}>
              <span className={styles.controlLabel}>Bar align</span>
            <div className={styles.pillWrap} role="group" aria-label="Bar alignment">
              <button
                type="button"
                onClick={() => handleSetBeatOffset(beatOffset + 1)}
                title="Shift hits left by 1 beat"
                className={styles.pillBtn}
              >
                ‹ Beat
              </button>
              <button
                type="button"
                aria-pressed={
                  autoAlignment.beatOffset !== 0 && beatOffset === autoAlignment.beatOffset
                }
                onClick={() => handleSetBeatOffset(autoAlignment.beatOffset)}
                title={autoAlignment.reason}
                className={`${styles.pillBtn} ${
                  autoAlignment.beatOffset !== 0 && beatOffset === autoAlignment.beatOffset
                    ? styles.pillBtnActive
                    : ''
                }`}
              >
                Auto
              </button>
              <button
                type="button"
                onClick={() => handleSetBeatOffset(beatOffset - 1)}
                title="Shift hits right by 1 beat"
                className={styles.pillBtn}
              >
                Beat ›
              </button>
              {beatOffset !== 0 && (
                <>
                  <span className={styles.offsetTag}>
                    {beatOffset > 0 ? `-${beatOffset}b` : `+${Math.abs(beatOffset)}b`}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleSetBeatOffset(0)}
                    title="Reset bar alignment to original recording"
                    className={styles.pillBtn}
                  >
                    Reset
                  </button>
                </>
              )}
            </div>
          </div>
          )}

          <div className={styles.controlGroup}>
            <span className={styles.controlLabel}>Groups</span>
            <div className={styles.pillWrap}>
              {INSTRUMENT_GROUPS.filter((g) => groupsPresentInTake.has(g.id)).map((g) => {
                const included = localGroupOverrides[g.id] ?? g.defaultIncluded;
                return (
                  <button
                    key={g.id}
                    type="button"
                    aria-pressed={included}
                    onClick={() => toggleLocalGroup(g.id)}
                    className={`${styles.pillBtn} ${
                      included ? styles.groupPillIncluded : styles.groupPillExcluded
                    }`}
                  >
                    {g.shortLabel}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {analysisTab === 'timing' ? (
        <>
          {/* Full Stats Summary */}
          <section className={styles.statsGrid} aria-label="Take timing statistics">
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Median</span>
              <span className={`${styles.statValue} ${medianToneClass ?? ''}`}>
                {stats.count > 0 ? formatSigned(medianVal, unitSuffix) : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Mean</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? formatSigned(meanVal, unitSuffix) : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Std dev</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? `${stdDevVal.toFixed(1)}${unitSuffix}` : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>IQR</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? `${iqrVal.toFixed(1)}${unitSuffix}` : '—'}
              </span>
              {stats.count >= 2 && unit === 'ms' && (
                <span className={styles.statSub}>
                  {formatSigned(stats.q1Ms, '')} .. {formatSigned(stats.q3Ms, ' ms')}
                </span>
              )}
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Within ±{preset.pocketTargetMs} ms</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? `${Math.round(pocketPct)}%` : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Within ±20 ms</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? `${Math.round(stats.pctWithin20ms)}%` : '—'}
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                inspectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
              }
              className={`${styles.statCard} ${styles.statCardButton}`}
            >
              <span className={styles.statLabel}>Outliers</span>
              <span className={styles.statValue}>
                {stats.count > 0 ? `${Math.round((stats.outlierCount / stats.count) * 100)}%` : '—'}
              </span>
              <span className={styles.statSub}>{stats.outlierCount} hits</span>
            </button>
          </section>

          {/* Expandable Played-Rhythm Transcription */}
          <NotationStrip
            bars={transcribedBars}
            colorMode={notationColorMode}
            onChangeColorMode={setNotationColorMode}
            selectedBarIndex={selectedBarIndex}
            onSelectBar={jumpToInspectorBar}
            onTimeHalfWidthMs={preset.onTimeHalfWidthMs}
          />

          {/* Wrap-around flag banner */}
          {wrapReport.hasWrapAround && (
            <section className={styles.wrapBanner} role="status" aria-label="Wrap-around warning">
              <p className={styles.wrapBannerTitle}>
                Possible snap-boundary wrap-around detected in {wrapReport.flaggedBars.length}{' '}
                {wrapReport.flaggedBars.length === 1 ? 'bar' : 'bars'}
              </p>
              <div className={styles.wrapList}>
                {wrapReport.flaggedBars.map((flag) => (
                  <div key={flag.barIndex} className={styles.wrapItem}>
                    <span>
                      <strong>Bar {flag.barIndex + 1}:</strong> {flag.reason}
                      {flag.transitionCount > 0 ? ` (${flag.transitionCount} phase jump)` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => jumpToInspectorBar(flag.barIndex)}
                      className={styles.wrapInspectBtn}
                    >
                      Inspect Bar {flag.barIndex + 1}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Overall Distribution (Click vs. Drift-compensated) */}
          <section className={styles.sectionCard}>
            {(canShowCompensated || driftCompensation.unwrappedHitCount > 0) && (
              <div className={styles.diagHeader}>
                <div className={styles.driftTitleRow}>
                  <span className={styles.controlLabel}>Reference</span>
                  {driftCompensation.unwrappedHitCount > 0 && (
                    <span className={styles.unwrappedBadge}>
                      {driftCompensation.unwrappedHitCount}{' '}
                      {driftCompensation.unwrappedHitCount === 1 ? 'hit' : 'hits'} unwrapped
                    </span>
                  )}
                </div>
                {canShowCompensated && (
                  <div
                    className={styles.segmented}
                    role="group"
                    aria-label="Histogram reference mode"
                  >
                    <button
                      type="button"
                      aria-pressed={activeHistogramMode === 'click'}
                      onClick={() => setHistogramMode('click')}
                      className={`${styles.segBtn} ${
                        activeHistogramMode === 'click' ? styles.segBtnActive : ''
                      }`}
                    >
                      Vs. click
                    </button>
                    <button
                      type="button"
                      aria-pressed={activeHistogramMode === 'compensated'}
                      onClick={() => setHistogramMode('compensated')}
                      className={`${styles.segBtn} ${
                        activeHistogramMode === 'compensated' ? styles.segBtnActive : ''
                      }`}
                    >
                      Drift-compensated
                    </button>
                  </div>
                )}
              </div>
            )}
            <TimingHistogramSvg
              data={
                activeHistogramMode === 'compensated'
                  ? unit === 'pct'
                    ? driftCompensation.compensatedHistogramPct
                    : driftCompensation.compensatedHistogramMs
                  : unit === 'pct'
                    ? analysis.histogramPct
                    : analysis.histogramMs
              }
              boundaries={unit === 'ms' ? boundaries : []}
              onTimeHalfWidth={
                unit === 'pct' ? preset.onTimeHalfWidthPct : preset.onTimeHalfWidthMs
              }
              title={
                activeHistogramMode === 'compensated'
                  ? `Drift-compensated distribution (${unit === 'pct' ? '% of subdivision' : 'ms'})`
                  : undefined
              }
              ariaLabel={
                activeHistogramMode === 'compensated'
                  ? 'Drift-compensated internal pocket timing histogram'
                  : undefined
              }
            />

            {(driftCompensation.anchors.length >= 2 || driftCompensation.unwrappedHitCount > 0) && (
              <div className={styles.driftDetailsWrap}>
                {driftCompensation.segments.length > 0 && (
                  <div className={styles.driftSegmentRow}>
                    <span className={styles.controlLabel}>Drift runs:</span>
                    {driftCompensation.segments.map((seg) => (
                      <button
                        key={`${seg.startBarIndex}-${seg.endBarIndex}`}
                        type="button"
                        onClick={() => jumpToInspectorBar(seg.startBarIndex)}
                        className={`${styles.driftSegmentChip} ${
                          seg.direction === 'rushing'
                            ? styles.driftSegmentEarly
                            : styles.driftSegmentLate
                        }`}
                      >
                        Bars {seg.startBarIndex + 1}–{seg.endBarIndex + 1} ·{' '}
                        {seg.direction === 'rushing' ? 'rushed' : 'dragged'}{' '}
                        {formatSigned(seg.deltaMs, ' ms')} ({formatSigned(seg.rateMsPerBar, ' ms')}
                        /bar · ~{seg.effectiveBpm.toFixed(1)} bpm)
                      </button>
                    ))}
                  </div>
                )}

                {driftCompensation.anchors.length >= 2 && (
                  <div className={styles.diagCompareGrid}>
                    <button
                      type="button"
                      aria-pressed={activeHistogramMode === 'click'}
                      onClick={() => setHistogramMode('click')}
                      className={`${styles.diagTile} ${styles.diagTileButton} ${
                        activeHistogramMode === 'click' ? styles.diagTileActive : ''
                      }`}
                    >
                      <span className={styles.diagTileTitle}>Vs. metronome click</span>
                      <span className={styles.diagTileStats}>
                        Std {driftCompensation.rawStats.stdDevMs.toFixed(1)} ms · IQR{' '}
                        {driftCompensation.rawStats.iqrMs.toFixed(1)} ms · ±{preset.pocketTargetMs}
                        ms{' '}
                        {Math.round(
                          computePctWithinMs(
                            analysis.hits.filter((h) => h.barIndex >= 0),
                            preset.pocketTargetMs,
                          ),
                        )}
                        % · ±20ms {Math.round(driftCompensation.rawStats.pctWithin20ms)}% ·{' '}
                        {driftCompensation.rawStats.outlierCount} outliers
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={activeHistogramMode === 'compensated'}
                      onClick={() => setHistogramMode('compensated')}
                      className={`${styles.diagTile} ${styles.diagTileButton} ${
                        driftCompensation.hasSignificantDrift ? styles.diagTileHighlight : ''
                      } ${activeHistogramMode === 'compensated' ? styles.diagTileActive : ''}`}
                    >
                      <span className={styles.diagTileTitle}>
                        Drift-compensated (internal pocket)
                      </span>
                      <span className={styles.diagTileStats}>
                        Std {driftCompensation.compensatedStats.stdDevMs.toFixed(1)} ms · IQR{' '}
                        {driftCompensation.compensatedStats.iqrMs.toFixed(1)} ms · ±
                        {preset.pocketTargetMs}ms{' '}
                        {Math.round(
                          computePctWithinMs(
                            driftCompensation.compensatedHits,
                            preset.pocketTargetMs,
                          ),
                        )}
                        % · ±20ms {Math.round(driftCompensation.compensatedStats.pctWithin20ms)}% ·{' '}
                        {driftCompensation.compensatedStats.outlierCount} outliers
                      </span>
                    </button>
                  </div>
                )}

                {driftCompensation.insights.length > 0 && (
                  <ul className={styles.insightList}>
                    {driftCompensation.insights.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          {/* Bar-by-Bar Drift Timeline */}
          <section className={styles.sectionCard}>
            <DriftTimelineSvg
              points={analysis.driftByBar}
              unit={unit}
              onTimeHalfWidth={
                unit === 'pct' ? preset.onTimeHalfWidthPct : preset.onTimeHalfWidthMs
              }
              selectedBarIndex={selectedBarIndex}
              flaggedBarIndices={wrapReport.flaggedBarIndices}
              fillBarIndices={fillBarIndices}
              onSelectBar={(barIndex) => jumpToInspectorBar(barIndex)}
            />
          </section>

          {/* Groove vs. Fill Diagnostics */}
          {(grooveFill.grooveStats.count > 0 || grooveFill.fillStats.count > 0) && (
            <section className={styles.sectionCard} aria-label="Groove vs. fill diagnostics">
              <div className={styles.diagHeader}>
                <h3 className={styles.sectionHeading}>Groove vs. fill diagnostics</h3>
                {grooveFill.grooveMedianDeltaMs !== null && (
                  <span className={styles.statSub}>
                    Fill vs. groove delta: {formatSigned(grooveFill.grooveMedianDeltaMs, ' ms')}
                  </span>
                )}
              </div>

              <div className={styles.diagCompareGrid}>
                <div className={styles.diagTile}>
                  <span className={styles.diagTileTitle}>Core groove (kick, snare, hi-hat)</span>
                  <span className={styles.diagTileStats}>
                    {grooveFill.grooveStats.count > 0
                      ? `${grooveFill.grooveStats.count} hits · median ${formatSigned(
                          grooveFill.grooveStats.medianMs,
                          ' ms',
                        )} · std ${grooveFill.grooveStats.stdDevMs.toFixed(1)} · IQR ${grooveFill.grooveStats.iqrMs.toFixed(1)}`
                      : 'No groove hits'}
                  </span>
                </div>
                <div className={styles.diagTile}>
                  <span className={styles.diagTileTitle}>Fills &amp; accents (toms, cymbals)</span>
                  <span className={styles.diagTileStats}>
                    {grooveFill.fillStats.count > 0
                      ? `${grooveFill.fillStats.count} hits · median ${formatSigned(
                          grooveFill.fillStats.medianMs,
                          ' ms',
                        )} · std ${grooveFill.fillStats.stdDevMs.toFixed(1)} · IQR ${grooveFill.fillStats.iqrMs.toFixed(1)}`
                      : 'No tom or cymbal hits'}
                  </span>
                </div>
              </div>

              {grooveFill.insights.length > 0 && (
                <ul className={styles.insightList}>
                  {grooveFill.insights.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}

              {grooveFill.highDriftBars.length > 0 && (
                <div className={styles.driftChips}>
                  <span className={styles.controlLabel}>High-drift bars:</span>
                  {grooveFill.highDriftBars.slice(0, 10).map((b) => (
                    <button
                      key={b.barIndex}
                      type="button"
                      onClick={() => jumpToInspectorBar(b.barIndex)}
                      className={styles.driftChip}
                    >
                      Bar {b.barIndex + 1} ({formatSigned(b.medianMs, ' ms')}
                      {b.isLikelyFill ? ' · fill' : ''})
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Outlier Inspection & Bar Zoom */}
          <div ref={inspectorRef}>
            <OutlierInspector
              hits={analysis.hits}
              beatsPerBar={beatsPerBar}
              subdivision={detection.subdivision}
              unit={unit}
              chartRangeMs={analysis.histogramMs.range}
              onTimeHalfWidthMs={preset.onTimeHalfWidthMs}
              onTimeHalfWidthPct={preset.onTimeHalfWidthPct}
              wrapReport={wrapReport}
              selectedBarIndex={selectedBarIndex}
              onSelectBar={setSelectedBarIndex}
              transcribedBars={transcribedBars}
              notationColorMode={notationColorMode}
              onChangeNotationColorMode={setNotationColorMode}
            />
          </div>

          {/* Per-Group Histograms with Expandable Per-Pad Drill-Down */}
          {groupBreakdowns.length > 0 && (
            <section aria-label="Per-group timing histograms">
              <div className={styles.groupGrid}>
                {groupBreakdowns.map((group) => {
                  const meta = getInstrumentGroup(group.groupId);
                  const isExpanded = expandedGroups.has(group.groupId);
                  const gMedian =
                    unit === 'pct' ? group.stats.medianPctOfSubdivision : group.stats.medianMs;
                  const gStd =
                    unit === 'pct' ? group.stats.stdDevPctOfSubdivision : group.stats.stdDevMs;
                  const gIqr = unit === 'pct' ? group.stats.iqrPctOfSubdivision : group.stats.iqrMs;
                  return (
                    <article key={group.groupId} className={styles.groupCard}>
                      <div className={styles.groupCardHeader}>
                        <div className={styles.groupTitleRow}>
                          <span
                            className={`${styles.groupSwatch} ${groupSwatchClass(group.groupId)}`}
                          />
                          <span className={styles.groupName}>{meta.label}</span>
                          <span className={styles.groupCount}>{group.stats.count} hits</span>
                        </div>
                        {group.pads.length > 1 && (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleGroupExpand(group.groupId)}
                            className={styles.expandBtn}
                          >
                            {isExpanded ? 'Hide pads ▴' : `${group.pads.length} pads ▾`}
                          </button>
                        )}
                      </div>

                      <div className={styles.groupStatsLine}>
                        <span>Med {formatSigned(gMedian, unitSuffix)}</span>
                        <span>
                          Std {gStd.toFixed(1)}
                          {unitSuffix}
                        </span>
                        <span>
                          IQR {gIqr.toFixed(1)}
                          {unitSuffix}
                        </span>
                        <span>
                          ±{preset.pocketTargetMs}ms{' '}
                          {Math.round(
                            computePctWithinMs(
                              analysis.hits.filter(
                                (h) => (h.hit.groupId ?? 'other') === group.groupId,
                              ),
                              preset.pocketTargetMs,
                            ),
                          )}
                          %
                        </span>
                      </div>

                      <TimingHistogramSvg
                        data={unit === 'pct' ? group.histogramPct : group.histogramMs}
                        boundaries={unit === 'ms' ? boundaries : []}
                        onTimeHalfWidth={
                          unit === 'pct' ? preset.onTimeHalfWidthPct : preset.onTimeHalfWidthMs
                        }
                        compact
                        hideHeader
                        ariaLabel={`${meta.label} timing histogram`}
                      />

                      {isExpanded && (
                        <div className={styles.padList}>
                          {group.pads.map((pad) => {
                            const pMed =
                              unit === 'pct'
                                ? pad.stats.medianPctOfSubdivision
                                : pad.stats.medianMs;
                            const pStd =
                              unit === 'pct'
                                ? pad.stats.stdDevPctOfSubdivision
                                : pad.stats.stdDevMs;
                            return (
                              <div key={pad.articulationId} className={styles.padCard}>
                                <div className={styles.padHeader}>
                                  <span className={styles.padName}>{pad.padLabel}</span>
                                  <span className={styles.padMeta}>
                                    {pad.stats.count} {pad.stats.count === 1 ? 'hit' : 'hits'} · Med{' '}
                                    {formatSigned(pMed, unitSuffix)} · Std {pStd.toFixed(1)}
                                    {unitSuffix}
                                  </span>
                                </div>
                                <TimingHistogramSvg
                                  data={unit === 'pct' ? pad.histogramPct : pad.histogramMs}
                                  onTimeHalfWidth={
                                    unit === 'pct'
                                      ? preset.onTimeHalfWidthPct
                                      : preset.onTimeHalfWidthMs
                                  }
                                  compact
                                  hideHeader
                                  ariaLabel={`${pad.padLabel} timing histogram`}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </>
      ) : (
        <>
          {/* Dynamics Stats Summary */}
          <section className={styles.statsGrid} aria-label="Take velocity statistics">
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Median</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0 ? dynamics.stats.median.toFixed(1) : '—'}
              </span>
              {dynamics.stats.count > 0 && (
                <span className={styles.statSub}>
                  {dynamics.stats.hiResCount > 0 ? '14-bit CC#88' : '7-bit MIDI'}
                </span>
              )}
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>IQR</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0 ? dynamics.stats.iqr.toFixed(1) : '—'}
              </span>
              {dynamics.stats.count >= 2 && (
                <span className={styles.statSub}>
                  {dynamics.stats.q1.toFixed(1)} .. {dynamics.stats.q3.toFixed(1)}
                </span>
              )}
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Std dev</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0 ? dynamics.stats.stdDev.toFixed(1) : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Within ±10 vel</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0 ? `${Math.round(dynamics.stats.pctWithin10Vel)}%` : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>CV</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0 ? `${dynamics.stats.cvPct.toFixed(1)}%` : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Range</span>
              <span className={styles.statValue}>
                {dynamics.stats.count > 0
                  ? `${Math.round(dynamics.stats.min)}–${Math.round(dynamics.stats.max)}`
                  : '—'}
              </span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Beat contrast</span>
              <span className={styles.statValue}>
                {dynamics.beatPosition.medianDelta !== null
                  ? formatSigned(dynamics.beatPosition.medianDelta, '')
                  : '—'}
              </span>
              {dynamics.beatPosition.medianDelta !== null && (
                <span className={styles.statSub}>on − off vel</span>
              )}
            </div>
          </section>

          {/* Overall Velocity Histogram */}
          <section className={styles.sectionCard}>
            <div className={styles.dynamicsChartHeader}>
              <div className={styles.controlGroup}>
                <span className={styles.controlLabel}>Colour by</span>
                <div className={styles.segmented} role="group" aria-label="Velocity bar colouring">
                  <button
                    type="button"
                    aria-pressed={velocityColorMode === 'dynamic-layer'}
                    onClick={() => setVelocityColorMode('dynamic-layer')}
                    className={`${styles.segBtn} ${
                      velocityColorMode === 'dynamic-layer' ? styles.segBtnActive : ''
                    }`}
                  >
                    Dynamic layers
                  </button>
                  <button
                    type="button"
                    aria-pressed={velocityColorMode === 'beat-role'}
                    onClick={() => setVelocityColorMode('beat-role')}
                    className={`${styles.segBtn} ${
                      velocityColorMode === 'beat-role' ? styles.segBtnActive : ''
                    }`}
                  >
                    Beats vs. off-beats
                  </button>
                  <button
                    type="button"
                    aria-pressed={velocityColorMode === 'default'}
                    onClick={() => setVelocityColorMode('default')}
                    className={`${styles.segBtn} ${
                      velocityColorMode === 'default' ? styles.segBtnActive : ''
                    }`}
                  >
                    All
                  </button>
                </div>
              </div>

              <div className={styles.dynamicsLegend}>
                {velocityColorMode === 'beat-role' ? (
                  <>
                    <span className={styles.legendItem}>
                      <span className={`${styles.legendSwatch} ${styles.legendSwatchOnBeat}`} />
                      Main beats
                    </span>
                    <span className={styles.legendItem}>
                      <span className={`${styles.legendSwatch} ${styles.legendSwatchOffBeat}`} />
                      Off-beats
                    </span>
                  </>
                ) : velocityColorMode === 'dynamic-layer' &&
                  dynamics.histogram.layerSplit.isBimodal ? (
                  <>
                    <span className={styles.legendItem}>
                      <span className={`${styles.legendSwatch} ${styles.legendSwatchGhost}`} />
                      Ghost
                    </span>
                    <span className={styles.legendItem}>
                      <span className={`${styles.legendSwatch} ${styles.legendSwatchAccent}`} />
                      Accent
                    </span>
                  </>
                ) : null}
              </div>
            </div>

            <VelocityHistogramSvg data={dynamics.histogram} colorMode={velocityColorMode} />
          </section>

          {/* Pattern-Aware Dynamics Diagnostics */}
          <section className={styles.sectionCard} aria-label="Pattern-aware dynamics diagnostics">
            <div className={styles.diagHeader}>
              <h3 className={styles.sectionHeading}>Pattern-aware dynamics</h3>
              {dynamics.beatPosition.medianDelta !== null && (
                <span className={styles.statSub}>
                  Main vs. off-beat delta: {formatSigned(dynamics.beatPosition.medianDelta, ' vel')}
                </span>
              )}
            </div>

            <div className={styles.diagCompareGrid}>
              <div className={styles.diagTile}>
                <span className={styles.diagTileTitle}>Main beats (1, 2, 3, 4)</span>
                <span className={styles.diagTileStats}>
                  {dynamics.beatPosition.onBeatStats.count > 0
                    ? `${dynamics.beatPosition.onBeatStats.count} hits · med ${dynamics.beatPosition.onBeatStats.median.toFixed(1)} · IQR ${dynamics.beatPosition.onBeatStats.iqr.toFixed(1)} · ±10 vel ${Math.round(dynamics.beatPosition.onBeatStats.pctWithin10Vel)}%`
                    : 'No main-beat hits'}
                </span>
              </div>
              <div className={styles.diagTile}>
                <span className={styles.diagTileTitle}>Off-beats / subdivisions</span>
                <span className={styles.diagTileStats}>
                  {dynamics.beatPosition.offBeatStats.count > 0
                    ? `${dynamics.beatPosition.offBeatStats.count} hits · med ${dynamics.beatPosition.offBeatStats.median.toFixed(1)} · IQR ${dynamics.beatPosition.offBeatStats.iqr.toFixed(1)} · ±10 vel ${Math.round(dynamics.beatPosition.offBeatStats.pctWithin10Vel)}%`
                    : 'No off-beat hits'}
                </span>
              </div>
            </div>

            {dynamics.histogram.layerSplit.isBimodal &&
              dynamics.histogram.layerSplit.ghostStats &&
              dynamics.histogram.layerSplit.accentStats && (
                <div className={styles.layerSummaryLine}>
                  <span>
                    Ghost med {dynamics.histogram.layerSplit.ghostStats.median.toFixed(1)} (IQR{' '}
                    {dynamics.histogram.layerSplit.ghostStats.iqr.toFixed(1)},{' '}
                    {dynamics.histogram.layerSplit.ghostStats.count} hits)
                  </span>
                  <span>
                    Accent med {dynamics.histogram.layerSplit.accentStats.median.toFixed(1)} (IQR{' '}
                    {dynamics.histogram.layerSplit.accentStats.iqr.toFixed(1)},{' '}
                    {dynamics.histogram.layerSplit.accentStats.count} hits)
                  </span>
                  <span>Δ {dynamics.histogram.layerSplit.separation.toFixed(1)} vel</span>
                </div>
              )}

            {dynamics.insights.length > 0 && (
              <ul className={styles.insightList}>
                {dynamics.insights.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
          </section>

          {/* Per-Group Velocity Histograms with Expandable Per-Pad Drill-Down */}
          {dynamics.groups.length > 0 && (
            <section aria-label="Per-group velocity histograms">
              <div className={styles.groupGrid}>
                {dynamics.groups.map((group) => {
                  const meta = getInstrumentGroup(group.groupId);
                  const isExpanded = expandedGroups.has(group.groupId);
                  const split = group.histogram.layerSplit;
                  return (
                    <article key={group.groupId} className={styles.groupCard}>
                      <div className={styles.groupCardHeader}>
                        <div className={styles.groupTitleRow}>
                          <span
                            className={`${styles.groupSwatch} ${groupSwatchClass(group.groupId)}`}
                          />
                          <span className={styles.groupName}>{meta.label}</span>
                          <span className={styles.groupCount}>{group.stats.count} hits</span>
                          {split.isBimodal && (
                            <span className={styles.bimodalBadge}>Ghost + Accent</span>
                          )}
                        </div>
                        {group.pads.length > 1 && (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleGroupExpand(group.groupId)}
                            className={styles.expandBtn}
                          >
                            {isExpanded ? 'Hide pads ▴' : `${group.pads.length} pads ▾`}
                          </button>
                        )}
                      </div>

                      <div className={styles.groupStatsLine}>
                        <span>Med {group.stats.median.toFixed(1)}</span>
                        <span>IQR {group.stats.iqr.toFixed(1)}</span>
                        <span>±10 vel {Math.round(group.stats.pctWithin10Vel)}%</span>
                        {group.beatPosition.medianDelta !== null && (
                          <span>Δ beats {formatSigned(group.beatPosition.medianDelta, '')}</span>
                        )}
                      </div>

                      {split.isBimodal && split.ghostStats && split.accentStats && (
                        <div className={styles.layerSubLine}>
                          Ghost med {split.ghostStats.median.toFixed(1)} (IQR{' '}
                          {split.ghostStats.iqr.toFixed(1)}) · Accent med{' '}
                          {split.accentStats.median.toFixed(1)} (IQR{' '}
                          {split.accentStats.iqr.toFixed(1)})
                        </div>
                      )}

                      <VelocityHistogramSvg
                        data={group.histogram}
                        colorMode={velocityColorMode}
                        compact
                        hideHeader
                        ariaLabel={`${meta.label} velocity histogram`}
                      />

                      {isExpanded && (
                        <div className={styles.padList}>
                          {group.pads.map((pad) => (
                            <div key={pad.articulationId} className={styles.padCard}>
                              <div className={styles.padHeader}>
                                <span className={styles.padName}>
                                  {pad.padLabel}
                                  {pad.histogram.layerSplit.isBimodal && (
                                    <span className={styles.bimodalBadge}>Ghost + Accent</span>
                                  )}
                                </span>
                                <span className={styles.padMeta}>
                                  {pad.stats.count} {pad.stats.count === 1 ? 'hit' : 'hits'} · Med{' '}
                                  {pad.stats.median.toFixed(1)} · IQR {pad.stats.iqr.toFixed(1)} ·
                                  ±10 vel {Math.round(pad.stats.pctWithin10Vel)}%
                                </span>
                              </div>
                              <VelocityHistogramSvg
                                data={pad.histogram}
                                colorMode={velocityColorMode}
                                compact
                                hideHeader
                                ariaLabel={`${pad.padLabel} velocity histogram`}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}

      {/* Session Metadata & MIDI Mapping Suffix */}
      <details className={styles.metadataFooter}>
        <summary className={styles.metadataSummary}>
          Session metadata &amp; MIDI mapping ({observedNoteMappings.length}{' '}
          {observedNoteMappings.length === 1 ? 'note' : 'notes'})
        </summary>
        <div className={styles.metadataBody}>
          <div className={styles.metadataStrip}>
            <span>
              Kit profile: <strong>{takeProfile.name}</strong>
            </span>
            <span>
              Clock:{' '}
              <strong>
                {take.clockMode === 'midi-clock-out'
                  ? 'MIDI Clock Out'
                  : take.clockMode === 'midi-clock-in'
                    ? 'MIDI Clock In'
                    : take.clockMode === 'backing-track'
                      ? 'Backing Track'
                      : 'Web Audio'}
              </strong>
            </span>
            <span>
              Time signature:{' '}
              <strong>
                {take.timeSignature[0]}/{take.timeSignature[1]}
              </strong>
            </span>
            <span>
              Subdivision:{' '}
              <strong>
                {take.subdivisionOverride !== null
                  ? `Manual (${detectedLabel})`
                  : `Auto (${detectedLabel})`}
              </strong>
            </span>
            <span>
              Schema: <strong>v{take.schemaVersion}</strong>
            </span>
            <span>
              Take ID: <strong>{take.id}</strong>
            </span>
          </div>

          {observedNoteMappings.length > 0 && (
            <div className={styles.mappingTableWrap}>
              <table className={styles.mappingTable}>
                <thead>
                  <tr>
                    <th className={styles.mappingTh}>MIDI note</th>
                    <th className={styles.mappingTh}>Pad / articulation</th>
                    <th className={styles.mappingTh}>Group</th>
                    <th className={styles.mappingTh}>Hits</th>
                    <th className={styles.mappingTh}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {observedNoteMappings.map((row) => (
                    <tr key={row.note} className={styles.mappingTr}>
                      <td className={`${styles.mappingTd} ${styles.mappingMono}`}>
                        {row.note} ({row.noteName})
                      </td>
                      <td className={styles.mappingTd}>{row.padLabel}</td>
                      <td className={styles.mappingTd}>{row.groupLabel}</td>
                      <td className={`${styles.mappingTd} ${styles.mappingMono}`}>{row.count}</td>
                      <td className={styles.mappingTd}>
                        {row.isIncluded ? (
                          <span className={styles.mappingStatusIncluded}>Included</span>
                        ) : (
                          <span className={styles.mappingStatusExcluded}>Excluded</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

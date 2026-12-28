import { useEffect, useMemo, useRef, useState } from 'react';
import {
  INSTRUMENT_GROUPS,
  getInstrumentGroup,
  resolveKitNote,
  type GroupInclusionOverrides,
  type InstrumentGroupId,
} from '../core/kit';
import { midiNoteName } from '../core/midi';
import {
  decodeColumnsToRawHits,
  summarizeTake,
  type StoredTake,
  type UpdateTakeMetaPatch,
} from '../core/storage';
import {
  analyzeTimingHits,
  classifyTimingZone,
  computeChartRangeMs,
  computeGrooveFillDiagnostics,
  computeGroupBreakdowns,
  computeMusicalBoundaries,
  detectSubdivision,
  detectWrapAround,
  getSubdivisionLabel,
  quantizeHits,
  type NoteTerminology,
  type RawBeatHit,
  type SubdivisionGrid,
  type SubdivisionMode,
} from '../core/timing';
import type { MidiSessionState } from '../app/useMidiSession';
import { DriftTimelineSvg, TimingHistogramSvg } from './charts';
import { OutlierInspector } from './OutlierInspector';
import styles from './PostTakeAnalysisPanel.module.css';

export interface PostTakeAnalysisPanelProps {
  readonly take: StoredTake;
  readonly midi: MidiSessionState;
  readonly terminology: NoteTerminology;
  readonly onUpdateMeta: (id: string, patch: UpdateTakeMetaPatch) => Promise<StoredTake | null>;
  readonly onExportTake: (take: StoredTake) => void;
  readonly onDeleteTake: (id: string) => Promise<void>;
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
  onUpdateMeta,
  onExportTake,
  onDeleteTake,
}: PostTakeAnalysisPanelProps) {
  const [unit, setUnit] = useState<'ms' | 'pct'>('ms');
  const [titleDraft, setTitleDraft] = useState(take.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selectedBarIndex, setSelectedBarIndex] = useState<number | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<InstrumentGroupId>>(new Set());
  const [localGroupOverrides, setLocalGroupOverrides] = useState<GroupInclusionOverrides>(
    midi.groupInclusionOverrides,
  );
  const inspectorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTitleDraft(take.title);
    setConfirmDelete(false);
    setSelectedBarIndex(null);
    setExpandedGroups(new Set());
  }, [take.id, take.title]);

  const summary = useMemo(() => summarizeTake(take), [take]);
  const takeProfile = useMemo(
    () => midi.availableProfiles.find((p) => p.id === take.kitProfileId) ?? midi.activeProfile,
    [midi.activeProfile, midi.availableProfiles, take.kitProfileId],
  );

  const beatsPerBar = take.timeSignature[0];
  const subdivisionMode: SubdivisionMode = take.subdivisionOverride ?? 'auto';

  const {
    analysis,
    boundaries,
    groupBreakdowns,
    wrapReport,
    grooveFill,
    excludedCount,
    groupsPresentInTake,
    observedNoteMappings,
  } = useMemo(() => {
    const rawDecoded = decodeColumnsToRawHits(take);
    const includedHits: RawBeatHit[] = [];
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
      includedHits.push({
        ...hit,
        groupId: resolved.group.id,
        padLabel: resolved.articulation.label,
        articulationId: resolved.articulation.id,
      });
    }

    const preliminary = detectSubdivision(includedHits, subdivisionMode);
    const prelimQuantized = quantizeHits(includedHits, preliminary.subdivision, beatsPerBar);
    const absErrors = prelimQuantized.map((h) => Math.abs(h.errorMs));
    const { rangeMs, binWidthMs } = computeChartRangeMs(
      summary.medianBpm,
      preliminary.subdivision,
      absErrors,
    );

    const nextAnalysis = analyzeTimingHits(includedHits, {
      subdivisionMode,
      beatsPerBar,
      histogramRangeMs: rangeMs,
      histogramBinWidthMs: binWidthMs,
    });

    const nextBoundaries = computeMusicalBoundaries(
      summary.medianBpm,
      nextAnalysis.detection.subdivision,
      nextAnalysis.histogramMs.range,
      terminology,
    );

    const nextGroups = computeGroupBreakdowns(nextAnalysis.hits, {
      histogramRangeMs: nextAnalysis.histogramMs.range,
      histogramBinWidthMs: nextAnalysis.histogramMs.binWidth,
    });

    const nextWrap = detectWrapAround(nextAnalysis.hits);
    const nextGrooveFill = computeGrooveFillDiagnostics(
      nextAnalysis.hits,
      nextGroups,
      nextAnalysis.driftByBar,
    );

    return {
      analysis: nextAnalysis,
      boundaries: nextBoundaries,
      groupBreakdowns: nextGroups,
      wrapReport: nextWrap,
      grooveFill: nextGrooveFill,
      excludedCount: excluded,
      groupsPresentInTake: present,
      observedNoteMappings: Array.from(mappingMap.values()).sort((a, b) => a.note - b.note),
    };
  }, [
    beatsPerBar,
    localGroupOverrides,
    midi.activeOverrides,
    subdivisionMode,
    summary.medianBpm,
    take,
    takeProfile,
    terminology,
  ]);

  const { stats, detection } = analysis;
  const detectedLabel = getSubdivisionLabel(detection.subdivision, terminology);
  const unitSuffix = unit === 'pct' ? '%' : ' ms';
  const medianVal = unit === 'pct' ? stats.medianPctOfSubdivision : stats.medianMs;
  const meanVal = unit === 'pct' ? stats.meanPctOfSubdivision : stats.meanMs;
  const stdDevVal = unit === 'pct' ? stats.stdDevPctOfSubdivision : stats.stdDevMs;
  const iqrVal = unit === 'pct' ? stats.iqrPctOfSubdivision : stats.iqrMs;
  const medianZone = stats.count > 0 ? classifyTimingZone(medianVal, 10) : null;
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
    inspectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
          <span>{formatDate(take.createdAt)}</span>
          <span>{formatDuration(summary.durationSec)}</span>
          <span>{bpmLabel}</span>
          <span>
            {take.timeSignature[0]}/{take.timeSignature[1]}
          </span>
          <span>
            {stats.count} included{excludedCount > 0 ? ` (${excludedCount} excluded)` : ''}
          </span>
          <span>{takeProfile.name}</span>
        </div>

        <div className={styles.controlsBar}>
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
          <span className={styles.statLabel}>Within ±10 ms</span>
          <span className={styles.statValue}>
            {stats.count > 0 ? `${Math.round(stats.pctWithin10ms)}%` : '—'}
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

      {/* Overall Distribution */}
      <section className={styles.sectionCard}>
        <TimingHistogramSvg
          data={unit === 'pct' ? analysis.histogramPct : analysis.histogramMs}
          boundaries={unit === 'ms' ? boundaries : []}
        />
      </section>

      {/* Bar-by-Bar Drift Timeline */}
      <section className={styles.sectionCard}>
        <DriftTimelineSvg
          points={analysis.driftByBar}
          unit={unit}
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
          wrapReport={wrapReport}
          selectedBarIndex={selectedBarIndex}
          onSelectBar={setSelectedBarIndex}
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
                    <span>±10ms {Math.round(group.stats.pctWithin10ms)}%</span>
                  </div>

                  <TimingHistogramSvg
                    data={unit === 'pct' ? group.histogramPct : group.histogramMs}
                    boundaries={unit === 'ms' ? boundaries : []}
                    compact
                    hideHeader
                    ariaLabel={`${meta.label} timing histogram`}
                  />

                  {isExpanded && (
                    <div className={styles.padList}>
                      {group.pads.map((pad) => {
                        const pMed =
                          unit === 'pct' ? pad.stats.medianPctOfSubdivision : pad.stats.medianMs;
                        const pStd =
                          unit === 'pct' ? pad.stats.stdDevPctOfSubdivision : pad.stats.stdDevMs;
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

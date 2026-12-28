import { useMemo, useState } from 'react';
import { INSTRUMENT_GROUPS, LEARNABLE_ARTICULATIONS, type PadArticulation } from '../core/kit';
import { midiNoteName } from '../core/midi';
import type { MidiSessionState } from '../app/useMidiSession';
import styles from './MidiInspectorDrawer.module.css';

function formatRelTime(ms: number): string {
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const rem = Math.floor(ms % 1000);
  return `+${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

function logSummaryClass(kind: MidiSessionState['recentEvents'][number]['kind']): string {
  switch (kind) {
    case 'note-hit':
      return styles.logNoteHit ?? '';
    case 'poly-aftertouch':
      return styles.logPolyAt ?? '';
    case 'cc':
      return styles.logCc ?? '';
    case 'sysex':
      return styles.logSysex ?? '';
    default:
      return styles.logOther ?? '';
  }
}

export interface MidiInspectorDrawerProps {
  readonly state: MidiSessionState;
}

type DrawerTab = 'hits' | 'learn' | 'raw';

export function MidiInspectorDrawer({ state }: MidiInspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('hits');
  const [showCc, setShowCc] = useState(true);
  const [showPolyAt, setShowPolyAt] = useState(true);
  const [showSysex, setShowSysex] = useState(true);

  const visibleHits = useMemo(() => state.recentHits.slice().reverse(), [state.recentHits]);

  const visibleEvents = useMemo(
    () =>
      state.recentEvents
        .filter((ev) => {
          if (ev.kind === 'cc' && !showCc) return false;
          if (ev.kind === 'poly-aftertouch' && !showPolyAt) return false;
          if (ev.kind === 'sysex' && !showSysex) return false;
          return true;
        })
        .slice()
        .reverse(),
    [state.recentEvents, showCc, showPolyAt, showSysex],
  );

  const groupedArticulations = useMemo(() => {
    const map = new Map<string, PadArticulation[]>();
    for (const art of LEARNABLE_ARTICULATIONS) {
      const list = map.get(art.groupId) ?? [];
      list.push(art);
      map.set(art.groupId, list);
    }
    return INSTRUMENT_GROUPS.map((group) => ({
      group,
      items: map.get(group.id) ?? [],
    })).filter((entry) => entry.items.length > 0);
  }, []);

  return (
    <section className={styles.drawer}>
      <div className={styles.drawerHeader}>
        <div className={styles.tabs}>
          <button
            type="button"
            onClick={() => setActiveTab('hits')}
            className={`${styles.tab} ${activeTab === 'hits' ? styles.tabActive : ''}`}
          >
            Played Hits ({state.recentHits.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('learn')}
            className={`${styles.tab} ${activeTab === 'learn' ? styles.tabActive : ''}`}
          >
            Kit Map & MIDI Learn
            {state.overrideCount > 0 ? ` (${state.overrideCount})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('raw')}
            className={`${styles.tab} ${activeTab === 'raw' ? styles.tabActive : ''}`}
          >
            Raw MIDI Inspector ({state.observedNotes.length})
          </button>
        </div>

        <div className={styles.metaRow}>
          {state.activeProfile.hardwareMeta && (
            <span className={styles.chipHardware}>
              {state.activeProfile.hardwareMeta.model} Kit #
              {state.activeProfile.hardwareMeta.kitNumber}
              {state.activeProfile.hardwareMeta.firmware
                ? ` · fw ${state.activeProfile.hardwareMeta.firmware}`
                : ''}
            </span>
          )}
          {state.sysexEnabled && <span className={styles.chipSysex}>SysEx ON</span>}
        </div>
      </div>

      {activeTab === 'hits' ? (
        <div className={styles.tabBody}>
          <div className={styles.hitsToolbar}>
            <span className={styles.hitsHint}>
              Showing newest first (last 200 hits). Timing offsets arrive in M4.
            </span>
            <div className={styles.rawActions}>
              <button type="button" onClick={state.simulateSampleHit} className={styles.btnSim}>
                Simulate Hit
              </button>
              <button type="button" onClick={state.clear} className={styles.btnClear}>
                Clear
              </button>
            </div>
          </div>

          <div className={styles.hitsTableScroll}>
            <table className={styles.table}>
              <thead className={styles.thead}>
                <tr>
                  <th className={`${styles.th} ${styles.alignRight}`}>#</th>
                  <th className={styles.th}>Time</th>
                  <th className={`${styles.th} ${styles.thSans}`}>Pad</th>
                  <th className={`${styles.th} ${styles.thSans}`}>Group</th>
                  <th className={styles.th}>Note / Ch</th>
                  <th className={`${styles.th} ${styles.alignRight}`}>Vel 7b</th>
                  <th className={`${styles.th} ${styles.alignRight}`}>Vel 14b</th>
                  <th className={`${styles.th} ${styles.alignRight}`}>HH CC#4</th>
                  <th className={`${styles.th} ${styles.thSans}`}>Port</th>
                </tr>
              </thead>
              <tbody>
                {visibleHits.length === 0 ? (
                  <tr>
                    <td colSpan={9} className={styles.emptyCell}>
                      No hits recorded yet. Play a pad or click Simulate Hit.
                    </td>
                  </tr>
                ) : (
                  visibleHits.map((hit) => (
                    <tr
                      key={hit.hitSeq}
                      className={`${styles.tr} ${!hit.isIncluded ? styles.hitsRowExcluded : ''}`}
                    >
                      <td className={`${styles.td} ${styles.alignRight} ${styles.hitsSeqCell}`}>
                        {hit.hitSeq}
                      </td>
                      <td className={`${styles.td} ${styles.hitsTimeCell}`}>
                        {formatRelTime(hit.relTimeMs)}
                      </td>
                      <td className={`${styles.td} ${styles.tdSans} ${styles.hitsPadCell}`}>
                        {hit.padLabel}
                        {hit.isOverride && <span className={styles.hitsCustomTag}>Custom</span>}
                        {!hit.isMapped && <span className={styles.hitsUnmappedTag}>Unmapped</span>}
                      </td>
                      <td className={`${styles.td} ${styles.tdSans}`}>
                        <span>{hit.groupLabel}</span>
                        {!hit.isIncluded && <span className={styles.offTag}>Off</span>}
                      </td>
                      <td className={styles.td}>
                        <span className={styles.noteNumCell}>{hit.note}</span>{' '}
                        <span className={styles.noteNameMuted}>({hit.noteName})</span>{' '}
                        <span className={styles.padGroupMuted}>Ch {hit.channel}</span>
                      </td>
                      <td className={`${styles.td} ${styles.alignRight}`}>{hit.velocity7}</td>
                      <td className={`${styles.td} ${styles.alignRight}`}>
                        <span className={hit.hasHiResVelocity ? styles.velHiRes : styles.velDim}>
                          {hit.velocity14}
                          {hit.hasHiResVelocity ? '*' : ''}
                        </span>
                      </td>
                      <td className={`${styles.td} ${styles.alignRight}`}>
                        {hit.hiHatCc4 !== null ? hit.hiHatCc4 : '—'}
                      </td>
                      <td className={`${styles.td} ${styles.hitsPortCell}`}>{hit.portName}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : activeTab === 'learn' ? (
        <div className={styles.tabBody}>
          {state.learningTarget && (
            <div className={styles.learnBanner}>
              <span>
                Listening for next pad hit to bind{' '}
                <strong className={styles.learnBannerStrong}>{state.learningTarget.label}</strong>
                ...
              </span>
              <button type="button" onClick={state.cancelLearning} className={styles.btnWarning}>
                Cancel
              </button>
            </div>
          )}

          {state.lastLearnMessage && !state.learningTarget && (
            <div className={styles.learnSavedBanner}>{state.lastLearnMessage}</div>
          )}

          <div className={styles.profileBar}>
            <span>
              Profile: <strong className={styles.profileName}>{state.activeProfile.name}</strong> —{' '}
              {state.activeProfile.description}
            </span>
            {state.overrideCount > 0 && (
              <button type="button" onClick={state.resetAllOverrides} className={styles.btnDanger}>
                Reset All Overrides ({state.overrideCount})
              </button>
            )}
          </div>

          <div className={styles.groupGrid}>
            {groupedArticulations.map(({ group, items }) => (
              <div key={group.id} className={styles.groupCard}>
                <div className={styles.groupCardHeader}>
                  <h3 className={styles.groupHeading}>{group.label}</h3>
                  {!group.defaultIncluded && (
                    <span className={styles.defaultOffTag}>Off by default</span>
                  )}
                </div>
                <div className={styles.artList}>
                  {items.map((art) => {
                    const boundNotes = state.getNotesForArticulation(art.id);
                    const isLearning = state.learningTarget?.id === art.id;
                    const hasCustom = boundNotes.some(
                      (n) => state.activeOverrides[n] !== undefined,
                    );
                    return (
                      <div
                        key={art.id}
                        className={`${styles.artRow} ${isLearning ? styles.artRowLearning : ''}`}
                      >
                        <div className={styles.artInfo}>
                          <div className={styles.artTitleRow}>
                            <span className={styles.artLabel}>{art.label}</span>
                            {hasCustom && <span className={styles.customTag}>Custom</span>}
                          </div>
                          <div className={styles.artNotes}>
                            {boundNotes.length > 0
                              ? boundNotes.map((n) => `${n} (${midiNoteName(n)})`).join(', ')
                              : 'Unassigned'}
                          </div>
                        </div>
                        <div className={styles.artActions}>
                          {hasCustom && (
                            <button
                              type="button"
                              onClick={() => state.resetArticulationOverrides(art.id)}
                              className={styles.btnResetSmall}
                            >
                              Reset
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              isLearning ? state.cancelLearning() : state.startLearning(art)
                            }
                            className={`${styles.btnLearn} ${
                              isLearning ? styles.btnLearnActive : ''
                            }`}
                          >
                            {isLearning ? 'Cancel' : 'Learn'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className={styles.tabBody}>
          <div className={styles.rawToolbar}>
            <div className={styles.portControls}>
              <label htmlFor="midi-input-select" className={styles.fieldLabel}>
                Input Port
              </label>
              <select
                id="midi-input-select"
                value={state.selectedInputId}
                onChange={(e) => state.setSelectedInputId(e.target.value)}
                className={styles.portSelect}
              >
                <option value="all">All Inputs ({state.inputs.length})</option>
                {state.inputs.map((port) => (
                  <option key={port.id} value={port.id}>
                    {port.name}
                    {port.manufacturer ? ` — ${port.manufacturer}` : ''} [{port.state}]
                  </option>
                ))}
              </select>
              <span className={styles.portMeta}>{state.outputs.length} out</span>
            </div>

            <div className={styles.rawActions}>
              <span
                className={`${styles.clockPill} ${state.clockActive ? styles.clockPillActive : ''}`}
              >
                <span className={styles.clockDot} />
                0xF8 {state.clockActive ? 'ACTIVE' : 'IDLE'} ({state.clockTickCount})
              </span>
              <button type="button" onClick={state.simulateSampleHit} className={styles.btnSim}>
                Simulate Hit
              </button>
              <button type="button" onClick={state.clear} className={styles.btnClear}>
                Clear
              </button>
            </div>
          </div>

          <div className={styles.rawGrid}>
            <div className={styles.panelCol}>
              <h3 className={styles.groupHeading}>Observed Notes</h3>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead className={styles.thead}>
                    <tr>
                      <th className={styles.th}>Note</th>
                      <th className={`${styles.th} ${styles.thSans}`}>Pad / Group</th>
                      <th className={`${styles.th} ${styles.alignRight}`}>Hits</th>
                      <th className={`${styles.th} ${styles.alignRight}`}>Vel (14b)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.observedNotes.length === 0 ? (
                      <tr>
                        <td colSpan={4} className={styles.emptyCell}>
                          No notes observed yet.
                        </td>
                      </tr>
                    ) : (
                      state.observedNotes.map((row) => (
                        <tr key={row.key} className={styles.tr}>
                          <td className={`${styles.td} ${styles.noteNumCell}`}>
                            {row.note}{' '}
                            <span className={styles.noteNameMuted}>({row.noteName})</span>
                          </td>
                          <td className={`${styles.td} ${styles.tdSans}`}>
                            <span>{row.padLabel}</span>{' '}
                            <span className={styles.padGroupMuted}>[{row.groupLabel}]</span>
                            {!row.isIncluded && <span className={styles.offTag}>Off</span>}
                          </td>
                          <td className={`${styles.td} ${styles.alignRight} ${styles.hitsCell}`}>
                            {row.count}
                          </td>
                          <td className={`${styles.td} ${styles.alignRight}`}>
                            <span>{row.lastVel}</span>{' '}
                            <span className={row.lastHasHiRes ? styles.velHiRes : styles.velDim}>
                              ({row.lastVel14})
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className={styles.panelCol}>
              <div className={styles.panelHeaderRow}>
                <h3 className={styles.groupHeading}>Raw Event Log (last 60)</h3>
                <div className={styles.filterGroup}>
                  <label className={styles.filterLabel}>
                    <input
                      type="checkbox"
                      checked={showCc}
                      onChange={(e) => setShowCc(e.target.checked)}
                      className={styles.filterCheckbox}
                    />
                    CC
                  </label>
                  <label className={styles.filterLabel}>
                    <input
                      type="checkbox"
                      checked={showPolyAt}
                      onChange={(e) => setShowPolyAt(e.target.checked)}
                      className={styles.filterCheckbox}
                    />
                    PolyAT
                  </label>
                  <label className={styles.filterLabel}>
                    <input
                      type="checkbox"
                      checked={showSysex}
                      onChange={(e) => setShowSysex(e.target.checked)}
                      className={styles.filterCheckbox}
                    />
                    SysEx
                  </label>
                </div>
              </div>
              <div className={styles.logBox}>
                {visibleEvents.length === 0 ? (
                  <div className={styles.logEmpty}>No events in log yet.</div>
                ) : (
                  visibleEvents.map((ev) => (
                    <div key={ev.seq} className={styles.logRow}>
                      <span className={styles.logTime}>[{formatRelTime(ev.relTimeMs)}]</span>
                      <span className={styles.logChannel}>
                        {ev.channel !== null ? `ch${String(ev.channel).padStart(2, '0')}` : 'sys '}
                      </span>
                      <span className={styles.logHex}>{ev.hex}</span>
                      <span className={logSummaryClass(ev.kind)}>{ev.summary}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

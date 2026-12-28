import { useMemo, useState } from 'react';
import { INSTRUMENT_GROUPS, LEARNABLE_ARTICULATIONS, type PadArticulation } from '../core/kit';
import { midiNoteName } from '../core/midi';
import type { MidiSessionState } from '../app/useMidiSession';

function formatRelTime(ms: number): string {
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const rem = Math.floor(ms % 1000);
  return `+${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

export interface MidiInspectorDrawerProps {
  readonly state: MidiSessionState;
}

type DrawerTab = 'learn' | 'raw';

export function MidiInspectorDrawer({ state }: MidiInspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('learn');
  const [showCc, setShowCc] = useState(true);
  const [showPolyAt, setShowPolyAt] = useState(true);
  const [showSysex, setShowSysex] = useState(true);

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
    <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 shadow-lg">
      {/* Drawer Header & Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('learn')}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              activeTab === 'learn'
                ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            Kit Map & MIDI Learn
            {state.overrideCount > 0 ? ` (${state.overrideCount})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('raw')}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              activeTab === 'raw'
                ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            Raw MIDI Inspector ({state.observedNotes.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {state.activeProfile.hardwareMeta && (
            <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300 tabular-nums">
              {state.activeProfile.hardwareMeta.model} Kit #
              {state.activeProfile.hardwareMeta.kitNumber}
              {state.activeProfile.hardwareMeta.firmware
                ? ` · fw ${state.activeProfile.hardwareMeta.firmware}`
                : ''}
            </span>
          )}
          {state.sysexEnabled && (
            <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300">
              SysEx ON
            </span>
          )}
        </div>
      </div>

      {activeTab === 'learn' ? (
        <div className="mt-4 flex flex-col gap-4">
          {state.learningTarget && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/50 bg-amber-500/15 px-4 py-2.5 text-sm text-amber-100">
              <span>
                Listening for next pad hit to bind{' '}
                <strong className="font-semibold text-white">{state.learningTarget.label}</strong>
                ...
              </span>
              <button
                type="button"
                onClick={state.cancelLearning}
                className="rounded border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-100 hover:bg-amber-500/30"
              >
                Cancel
              </button>
            </div>
          )}

          {state.lastLearnMessage && !state.learningTarget && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              {state.lastLearnMessage}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>
              Profile: <strong className="text-slate-200">{state.activeProfile.name}</strong> —{' '}
              {state.activeProfile.description}
            </span>
            {state.overrideCount > 0 && (
              <button
                type="button"
                onClick={state.resetAllOverrides}
                className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20"
              >
                Reset All Overrides ({state.overrideCount})
              </button>
            )}
          </div>

          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {groupedArticulations.map(({ group, items }) => (
              <div
                key={group.id}
                className="rounded-lg border border-slate-800 bg-slate-950/80 p-3"
              >
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    {group.label}
                  </h3>
                  {!group.defaultIncluded && (
                    <span className="text-[10px] font-medium uppercase text-slate-500">
                      Off by default
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-1.5">
                  {items.map((art) => {
                    const boundNotes = state.getNotesForArticulation(art.id);
                    const isLearning = state.learningTarget?.id === art.id;
                    const hasCustom = boundNotes.some(
                      (n) => state.activeOverrides[n] !== undefined,
                    );
                    return (
                      <div
                        key={art.id}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                          isLearning
                            ? 'border-amber-500/60 bg-amber-500/15'
                            : 'border-slate-800/80 bg-slate-900/60'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-slate-200">{art.label}</span>
                            {hasCustom && (
                              <span className="rounded bg-sky-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-sky-300">
                                Custom
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400 tabular-nums">
                            {boundNotes.length > 0
                              ? boundNotes.map((n) => `${n} (${midiNoteName(n)})`).join(', ')
                              : 'Unassigned'}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {hasCustom && (
                            <button
                              type="button"
                              onClick={() => state.resetArticulationOverrides(art.id)}
                              className="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-400 hover:border-rose-500/40 hover:text-rose-200"
                            >
                              Reset
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              isLearning ? state.cancelLearning() : state.startLearning(art)
                            }
                            className={`rounded border px-2 py-0.5 text-[11px] font-semibold transition ${
                              isLearning
                                ? 'border-amber-400 bg-amber-500/30 text-amber-100'
                                : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-sky-500/50 hover:text-sky-200'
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
        <div className="mt-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <label
                htmlFor="midi-input-select"
                className="text-xs font-semibold uppercase tracking-wider text-slate-400"
              >
                Input Port
              </label>
              <select
                id="midi-input-select"
                value={state.selectedInputId}
                onChange={(e) => state.setSelectedInputId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                <option value="all">All Inputs ({state.inputs.length})</option>
                {state.inputs.map((port) => (
                  <option key={port.id} value={port.id}>
                    {port.name}
                    {port.manufacturer ? ` — ${port.manufacturer}` : ''} [{port.state}]
                  </option>
                ))}
              </select>
              <span className="text-xs text-slate-500 tabular-nums">
                {state.outputs.length} out
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums ${
                  state.clockActive
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    state.clockActive ? 'bg-emerald-400' : 'bg-slate-600'
                  }`}
                />
                0xF8 {state.clockActive ? 'ACTIVE' : 'IDLE'} ({state.clockTickCount})
              </span>
              <button
                type="button"
                onClick={state.simulateSampleHit}
                className="rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
              >
                Simulate Hit
              </button>
              <button
                type="button"
                onClick={state.clear}
                className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200"
              >
                Clear
              </button>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Observed Notes
              </h3>
              <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950">
                <table className="w-full text-left font-mono text-xs tabular-nums">
                  <thead className="border-b border-slate-800 bg-slate-900 text-[11px] uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="px-2.5 py-2">Note</th>
                      <th className="px-2.5 py-2 font-sans">Pad / Group</th>
                      <th className="px-2.5 py-2 text-right">Hits</th>
                      <th className="px-2.5 py-2 text-right">Vel (14b)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.observedNotes.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-6 text-center font-sans text-slate-500">
                          No notes observed yet.
                        </td>
                      </tr>
                    ) : (
                      state.observedNotes.map((row) => (
                        <tr key={row.key} className="border-b border-slate-900 last:border-b-0">
                          <td className="px-2.5 py-1.5 font-semibold text-slate-100">
                            {row.note}{' '}
                            <span className="font-normal text-slate-400">({row.noteName})</span>
                          </td>
                          <td className="px-2.5 py-1.5 font-sans">
                            <span className="text-slate-200">{row.padLabel}</span>{' '}
                            <span className="text-[11px] text-slate-500">[{row.groupLabel}]</span>
                            {!row.isIncluded && (
                              <span className="ml-1.5 rounded bg-slate-800 px-1 py-0.5 text-[9px] font-semibold uppercase text-slate-400">
                                Off
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-1.5 text-right text-sky-300">{row.count}</td>
                          <td className="px-2.5 py-1.5 text-right">
                            <span className="text-slate-100">{row.lastVel}</span>{' '}
                            <span
                              className={row.lastHasHiRes ? 'text-emerald-400' : 'text-slate-500'}
                            >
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

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Raw Event Log (last 60)
                </h3>
                <div className="flex items-center gap-3 text-xs text-slate-400">
                  <label className="inline-flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={showCc}
                      onChange={(e) => setShowCc(e.target.checked)}
                      className="accent-sky-400"
                    />
                    CC
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={showPolyAt}
                      onChange={(e) => setShowPolyAt(e.target.checked)}
                      className="accent-sky-400"
                    />
                    PolyAT
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={showSysex}
                      onChange={(e) => setShowSysex(e.target.checked)}
                      className="accent-sky-400"
                    />
                    SysEx
                  </label>
                </div>
              </div>
              <div className="h-64 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] leading-relaxed tabular-nums">
                {visibleEvents.length === 0 ? (
                  <div className="py-6 text-center font-sans text-xs text-slate-500">
                    No events in log yet.
                  </div>
                ) : (
                  visibleEvents.map((ev) => (
                    <div
                      key={ev.seq}
                      className="flex flex-wrap gap-x-2 border-b border-slate-900/80 py-0.5 last:border-b-0"
                    >
                      <span className="text-slate-500">[{formatRelTime(ev.relTimeMs)}]</span>
                      <span className="text-slate-400">
                        {ev.channel !== null ? `ch${String(ev.channel).padStart(2, '0')}` : 'sys '}
                      </span>
                      <span className="text-slate-500">{ev.hex}</span>
                      <span
                        className={
                          ev.kind === 'note-hit'
                            ? 'font-medium text-sky-300'
                            : ev.kind === 'poly-aftertouch'
                              ? 'text-amber-300/80'
                              : ev.kind === 'cc'
                                ? 'text-emerald-300/80'
                                : ev.kind === 'sysex'
                                  ? 'text-violet-300'
                                  : 'text-slate-300'
                        }
                      >
                        {ev.summary}
                      </span>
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

import { useMemo, useState } from 'react';
import type { MidiMonitorState } from '../app/useMidiMonitor';

function formatRelTime(ms: number): string {
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const rem = Math.floor(ms % 1000);
  return `+${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

function statusBadgeClasses(state: MidiMonitorState['connectionState']): string {
  switch (state) {
    case 'connected':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'connecting':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'unsupported':
    case 'error':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-300';
  }
}

export interface MidiMonitorViewProps {
  readonly state: MidiMonitorState;
}

export function MidiMonitorView({ state }: MidiMonitorViewProps) {
  const [showCc, setShowCc] = useState(true);
  const [showPolyAt, setShowPolyAt] = useState(true);

  const visibleEvents = useMemo(
    () =>
      state.recentEvents
        .filter((ev) => {
          if (ev.kind === 'cc' && !showCc) return false;
          if (ev.kind === 'poly-aftertouch' && !showPolyAt) return false;
          return true;
        })
        .slice()
        .reverse(),
    [state.recentEvents, showCc, showPolyAt],
  );

  const velPct = state.lastHit ? Math.round((state.lastHit.velocity7 / 127) * 100) : 0;
  const hhPct = state.hiHatCc4 !== null ? Math.round((state.hiHatCc4 / 127) * 100) : 0;

  return (
    <div className="min-h-screen bg-[#0b0e14] text-slate-100">
      <div className="mx-auto flex max-w-6xl flex-col gap-5 p-5 sm:p-6">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight text-slate-50">
              Drums — Timing Coach
            </h1>
            <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-xs font-medium text-sky-300">
              M1 · MIDI Monitor
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-wider ${statusBadgeClasses(state.connectionState)}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  state.connectionState === 'connected' ? 'bg-emerald-400' : 'bg-current'
                }`}
              />
              MIDI {state.connectionState}
            </span>
            <button
              type="button"
              onClick={state.reconnect}
              className="rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-slate-700"
            >
              Reconnect
            </button>
            <button
              type="button"
              onClick={state.clear}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200"
            >
              Clear
            </button>
          </div>
        </header>

        {/* Error banner */}
        {state.error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {state.error}
          </div>
        )}

        {/* Port & Clock bar */}
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex flex-wrap items-center gap-3">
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
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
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
              {state.outputs.length} output{state.outputs.length === 1 ? '' : 's'} detected
            </span>
          </div>

          <div className="flex items-center gap-3">
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 font-mono text-xs font-medium tabular-nums ${
                state.clockActive
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-slate-950 text-slate-400'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${state.clockActive ? 'bg-emerald-400' : 'bg-slate-600'}`}
              />
              0xF8 Clock {state.clockActive ? 'ACTIVE' : 'IDLE'} ({state.clockTickCount})
            </span>
            <button
              type="button"
              onClick={state.simulateSampleHit}
              className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
            >
              Simulate Hit
            </button>
          </div>
        </section>

        {/* Setup reminder when connected with zero hits */}
        {state.connectionState === 'connected' && state.totalHits === 0 && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
            Waiting for drum hits. If hitting pads shows nothing, verify on your Roland V51:{' '}
            <span className="font-mono font-semibold text-amber-100">
              [SETUP] → SYSTEM MIDI → [F1] BASIC → MIDI Tx/Rx Sw = ON
            </span>
            .
          </div>
        )}

        {/* Live Hit Pulse & Hi-Hat CC#4 */}
        <section className="grid gap-4 md:grid-cols-3">
          <div
            key={state.lastHit?.hitSeq ?? 'empty'}
            className="md:col-span-2 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Last Hit
              </span>
              <span className="font-mono text-xs text-slate-400 tabular-nums">
                Total Hits: <span className="text-slate-100 font-semibold">{state.totalHits}</span>
              </span>
            </div>

            {state.lastHit ? (
              <div className="mt-4 flex flex-col gap-4">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <div className="flex items-baseline gap-3">
                    <span className="font-mono text-5xl font-bold tracking-tight text-sky-300 tabular-nums">
                      {state.lastHit.note}
                    </span>
                    <span className="font-mono text-2xl font-medium text-slate-300">
                      {state.lastHit.noteName}
                    </span>
                    <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-300 tabular-nums">
                      Ch {state.lastHit.channel}
                    </span>
                  </div>
                  <span className="text-xs text-slate-500">{state.lastHit.portName}</span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-xs tabular-nums">
                    <span className="text-slate-400">
                      Velocity 7-bit:{' '}
                      <span className="text-slate-100 font-semibold">
                        {state.lastHit.velocity7}
                      </span>{' '}
                      / 127
                    </span>
                    <span className="text-slate-400">
                      14-bit:{' '}
                      <span
                        className={
                          state.lastHit.hasHiResVelocity
                            ? 'text-emerald-300 font-semibold'
                            : 'text-slate-300'
                        }
                      >
                        {state.lastHit.velocity14}
                      </span>
                      {state.lastHit.hasHiResVelocity ? ' (CC#88 paired)' : ''}
                    </span>
                  </div>
                  <div className="h-3 w-full overflow-hidden rounded-full bg-slate-950">
                    <div
                      className="h-full rounded-full bg-sky-400 transition-all duration-75"
                      style={{ width: `${velPct}%` }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-8 mb-4 text-center text-sm text-slate-500">
                Hit a pad on the V51 (or click <span className="text-slate-300">Simulate Hit</span>)
                to inspect live MIDI data.
              </p>
            )}
          </div>

          <div className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <div>
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Hi-Hat Pedal (CC#4)
              </span>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="font-mono text-4xl font-bold text-slate-100 tabular-nums">
                  {state.hiHatCc4 !== null ? state.hiHatCc4 : '—'}
                </span>
                <span className="font-mono text-xs text-slate-500">/ 127</span>
              </div>
            </div>
            <div className="mt-4 space-y-1.5">
              <div className="flex justify-between text-[11px] text-slate-500">
                <span>Open (0)</span>
                <span>Closed (127)</span>
              </div>
              <div className="h-3 w-full overflow-hidden rounded-full bg-slate-950">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-all duration-75"
                  style={{ width: `${hhPct}%` }}
                />
              </div>
            </div>
          </div>
        </section>

        {/* Observed Notes & Raw Event Log */}
        <section className="grid gap-5 lg:grid-cols-2">
          <div className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h2 className="text-sm font-semibold text-slate-200">Observed Notes</h2>
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950">
              <table className="w-full text-left font-mono text-xs tabular-nums">
                <thead className="border-b border-slate-800 bg-slate-900 text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Ch</th>
                    <th className="px-3 py-2">Note</th>
                    <th className="px-3 py-2 text-right">Count</th>
                    <th className="px-3 py-2 text-right">Min–Max</th>
                    <th className="px-3 py-2 text-right">Last (14-bit)</th>
                  </tr>
                </thead>
                <tbody>
                  {state.observedNotes.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center font-sans text-slate-500">
                        No notes observed yet.
                      </td>
                    </tr>
                  ) : (
                    state.observedNotes.map((row) => (
                      <tr key={row.key} className="border-b border-slate-900 last:border-b-0">
                        <td className="px-3 py-1.5 text-slate-400">{row.channel}</td>
                        <td className="px-3 py-1.5 font-semibold text-slate-100">
                          {row.note} <span className="font-normal text-slate-400">({row.noteName})</span>
                        </td>
                        <td className="px-3 py-1.5 text-right text-sky-300">{row.count}</td>
                        <td className="px-3 py-1.5 text-right text-slate-300">
                          {row.minVel}–{row.maxVel}
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          <span className="text-slate-100">{row.lastVel}</span>{' '}
                          <span className={row.lastHasHiRes ? 'text-emerald-400' : 'text-slate-500'}>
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

          <div className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-200">Raw Event Log (last 50)</h2>
              <div className="flex items-center gap-3 text-xs text-slate-400">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={showCc}
                    onChange={(e) => setShowCc(e.target.checked)}
                    className="accent-sky-400"
                  />
                  CC
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={showPolyAt}
                    onChange={(e) => setShowPolyAt(e.target.checked)}
                    className="accent-sky-400"
                  />
                  PolyAT
                </label>
              </div>
            </div>
            <div className="h-72 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11.5px] leading-relaxed tabular-nums">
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
        </section>
      </div>
    </div>
  );
}

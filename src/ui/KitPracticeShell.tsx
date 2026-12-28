import { useState, type ReactNode } from 'react';
import type { MidiSessionState } from '../app/useMidiSession';
import { MidiInspectorDrawer } from './MidiInspectorDrawer';

function statusBadgeClasses(state: MidiSessionState['connectionState']): string {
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

export interface KitPracticeShellProps {
  readonly midi: MidiSessionState;
  readonly headerSlot?: ReactNode;
}

export function KitPracticeShell({ midi, headerSlot }: KitPracticeShellProps) {
  const [inspectorOpen, setInspectorOpen] = useState(false);

  const velPct = midi.lastHit ? Math.round((midi.lastHit.velocity7 / 127) * 100) : 0;
  const hhPct = midi.hiHatCc4 !== null ? Math.round((midi.hiHatCc4 / 127) * 100) : 0;

  return (
    <div className="min-h-screen bg-[#0b0e14] text-slate-100">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4 sm:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight text-slate-50">
              Drums — Timing Coach
            </h1>
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider ${statusBadgeClasses(midi.connectionState)}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  midi.connectionState === 'connected' ? 'bg-emerald-400' : 'bg-current'
                }`}
              />
              MIDI {midi.connectionState}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Kit profile"
              value={midi.activeProfile.id}
              onChange={(e) => midi.selectProfile(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-100 focus:border-sky-500 focus:outline-none"
            >
              {midi.availableProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void midi.syncFromV51()}
              disabled={midi.syncStatus === 'syncing'}
              title="Reads active kit name, pad notes, and channels from Roland V51 via RQ1 SysEx (requires Receive Exclusive = ON and standalone Chromium)"
              className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-50"
            >
              {midi.syncStatus === 'syncing' ? 'Syncing V51...' : 'Sync V51 Kit'}
            </button>

            <button
              type="button"
              onClick={() => setInspectorOpen((open) => !open)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                inspectorOpen || midi.learningTarget
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                  : 'border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-700'
              }`}
            >
              {inspectorOpen ? 'Hide Inspector & Learn' : 'Inspector & Learn'}
              {midi.learningTarget ? ' ●' : ''}
            </button>

            <button
              type="button"
              onClick={midi.reconnect}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-slate-800 hover:text-slate-100"
            >
              Reconnect
            </button>
          </div>
        </header>

        {headerSlot}

        {midi.error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
            {midi.error}
          </div>
        )}

        {midi.syncMessage && (
          <div
            className={`rounded-lg border px-4 py-2 text-xs ${
              midi.syncStatus === 'error'
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                : midi.syncStatus === 'success'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-sky-500/40 bg-sky-500/10 text-sky-200'
            }`}
          >
            {midi.syncMessage}
          </div>
        )}

        <section className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-2.5">
          <span className="mr-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Included Groups
          </span>
          {midi.groupToggles.map((group) => (
            <button
              key={group.id}
              type="button"
              onClick={() => midi.toggleGroupInclusion(group.id)}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                group.included
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                  : 'border-slate-700 bg-slate-950 text-slate-500 line-through hover:text-slate-300'
              }`}
            >
              {group.shortLabel}
            </button>
          ))}
        </section>

        <section className="grid gap-4 md:grid-cols-3">
          <div
            key={midi.lastHit?.hitSeq ?? 'empty'}
            className={`md:col-span-2 rounded-xl border p-5 ${
              midi.lastHit && !midi.lastHit.isIncluded
                ? 'border-slate-700/80 bg-slate-900/40'
                : 'border-slate-800 bg-slate-900/70'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Last Hit
              </span>
              <span className="font-mono text-xs text-slate-400 tabular-nums">
                Total Hits: <span className="font-semibold text-slate-100">{midi.totalHits}</span>
              </span>
            </div>

            {midi.lastHit ? (
              <div className="mt-3 flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-baseline gap-3">
                    <span className="text-3xl font-bold tracking-tight text-slate-50 sm:text-4xl">
                      {midi.lastHit.padLabel}
                    </span>
                    <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-xs font-semibold text-sky-300">
                      {midi.lastHit.groupLabel}
                    </span>
                    {!midi.lastHit.isIncluded && (
                      <span className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase text-amber-200">
                        Excluded
                      </span>
                    )}
                    {midi.lastHit.isOverride && (
                      <span className="rounded-md border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase text-violet-200">
                        Custom
                      </span>
                    )}
                  </div>
                  <div className="flex items-baseline gap-2 font-mono text-xs text-slate-400 tabular-nums">
                    <span className="text-sm font-semibold text-slate-200">
                      {midi.lastHit.note}
                    </span>
                    <span>({midi.lastHit.noteName})</span>
                    <span>Ch {midi.lastHit.channel}</span>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-xs tabular-nums">
                    <span className="text-slate-400">
                      Velocity 7-bit:{' '}
                      <span className="font-semibold text-slate-100">{midi.lastHit.velocity7}</span>{' '}
                      / 127
                    </span>
                    <span className="text-slate-400">
                      14-bit:{' '}
                      <span
                        className={
                          midi.lastHit.hasHiResVelocity
                            ? 'font-semibold text-emerald-300'
                            : 'text-slate-300'
                        }
                      >
                        {midi.lastHit.velocity14}
                      </span>
                      {midi.lastHit.hasHiResVelocity ? ' (CC#88)' : ''}
                    </span>
                  </div>
                  <div className="h-3 w-full overflow-hidden rounded-full bg-slate-950">
                    <div
                      className={`h-full rounded-full transition-all duration-75 ${
                        midi.lastHit.isIncluded ? 'bg-sky-400' : 'bg-slate-600'
                      }`}
                      style={{ width: `${velPct}%` }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-6 mb-2 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-slate-400">
                  Hit a pad on your V51 (verify{' '}
                  <span className="font-mono text-slate-300">MIDI Tx/Rx Sw = ON</span>) to see live
                  pad detection.
                </p>
                <button
                  type="button"
                  onClick={midi.simulateSampleHit}
                  className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
                >
                  Simulate Hit
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <div>
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Hi-Hat Pedal (CC#4)
              </span>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="font-mono text-4xl font-bold text-slate-100 tabular-nums">
                  {midi.hiHatCc4 !== null ? midi.hiHatCc4 : '—'}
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

        {inspectorOpen && <MidiInspectorDrawer state={midi} />}
      </div>
    </div>
  );
}

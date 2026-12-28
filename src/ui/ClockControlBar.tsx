import { useState } from 'react';
import { TIME_SIGNATURE_PRESETS, timeSignatureKey, type ClickSubdivision } from '../core/clock';
import { isPreferredAudioOutput, type ClockControllerState } from '../app/useClock';

const SUBDIVISION_OPTIONS: ReadonlyArray<{ value: ClickSubdivision; label: string }> = [
  { value: 1, label: 'Beats' },
  { value: 2, label: '8ths' },
  { value: 3, label: 'Triplets' },
  { value: 4, label: '16ths' },
];

export interface ClockControlBarProps {
  readonly clock: ClockControllerState;
}

export function ClockControlBar({ clock }: ClockControlBarProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);

  const beats = Array.from({ length: clock.timeSignature.numerator }, (_, i) => i + 1);
  const activeKey = timeSignatureKey(clock.timeSignature);
  const isSixEight = clock.timeSignature.numerator === 6 && clock.timeSignature.denominator === 8;

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/75 p-4">
      {/* Main Row: Beat Pulse + Start/Stop + BPM */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        {/* Large Beat Pulse */}
        <div className="flex items-center gap-3">
          <div className="flex flex-col items-center pr-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Bar
            </span>
            <span className="font-mono text-2xl font-bold text-slate-200 tabular-nums">
              {clock.currentBar}
            </span>
          </div>
          <div className="flex items-center gap-2" aria-label="Beat indicator">
            {beats.map((beatNum) => {
              const isActive = clock.isRunning && clock.currentBeatInBar === beatNum;
              const isDownbeat = beatNum === 1;
              const isSecondary = isSixEight && beatNum === 4;

              let classes = 'border-slate-700 bg-slate-950 text-slate-500';
              if (isActive) {
                classes = isDownbeat
                  ? 'scale-110 border-amber-300 bg-amber-400 text-slate-950 shadow-[0_0_20px_rgba(251,191,36,0.55)]'
                  : isSecondary
                    ? 'scale-105 border-emerald-300 bg-emerald-400 text-slate-950 shadow-[0_0_16px_rgba(52,211,153,0.45)]'
                    : 'scale-105 border-sky-300 bg-sky-400 text-slate-950 shadow-[0_0_16px_rgba(56,189,248,0.45)]';
              } else if (isDownbeat) {
                classes = 'border-amber-500/40 bg-amber-500/10 text-amber-300';
              } else if (isSecondary) {
                classes = 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300';
              }

              return (
                <div
                  key={beatNum}
                  className={`flex h-12 w-12 items-center justify-center rounded-xl border font-mono text-xl font-bold transition-transform duration-75 tabular-nums sm:h-14 sm:w-14 sm:text-2xl ${classes}`}
                >
                  {beatNum}
                </div>
              );
            })}
          </div>
        </div>

        {/* Start/Stop & BPM */}
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => clock.nudgeBpm(-5)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              -5
            </button>
            <button
              type="button"
              onClick={() => clock.nudgeBpm(-1)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              -1
            </button>
            <div className="flex min-w-[5.5rem] flex-col items-center px-2">
              <span className="font-mono text-3xl font-bold leading-none text-slate-50 tabular-nums">
                {clock.bpm}
              </span>
              <span className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                BPM
              </span>
            </div>
            <button
              type="button"
              onClick={() => clock.nudgeBpm(1)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              +1
            </button>
            <button
              type="button"
              onClick={() => clock.nudgeBpm(5)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              +5
            </button>
          </div>

          <button
            type="button"
            onClick={clock.toggle}
            className={`min-w-[6.5rem] rounded-xl border px-5 py-2.5 text-sm font-bold tracking-wide transition ${
              clock.isRunning
                ? 'border-rose-400/60 bg-rose-500/20 text-rose-100 hover:bg-rose-500/30'
                : 'border-emerald-400/60 bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/30'
            }`}
          >
            {clock.isRunning ? 'Stop' : 'Start'}
            <span className="ml-1.5 text-[10px] font-normal opacity-75">[Space]</span>
          </button>
        </div>
      </div>

      {/* Controls Row: Slider, Time Signature, Subdivision, Volume, Settings */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-800/80 pt-3">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <input
              type="range"
              aria-label="Tempo BPM"
              min={40}
              max={240}
              step={1}
              value={Math.max(40, Math.min(240, clock.bpm))}
              onChange={(e) => clock.setBpm(Number(e.target.value))}
              className="w-28 accent-sky-400 sm:w-36"
            />
          </div>

          <div className="flex items-center gap-1" role="group" aria-label="Time signature">
            {TIME_SIGNATURE_PRESETS.map((ts) => {
              const key = timeSignatureKey(ts);
              const selected = key === activeKey;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => clock.setTimeSignature(ts)}
                  className={`rounded-md border px-2 py-1 font-mono text-xs font-semibold transition ${
                    selected
                      ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                      : 'border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {key}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1" role="group" aria-label="Click subdivision">
            {SUBDIVISION_OPTIONS.map((opt) => {
              const selected = clock.subdivision === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => clock.setSubdivision(opt.value)}
                  className={`rounded-md border px-2 py-1 text-xs font-medium transition ${
                    selected
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => clock.setMuted(!clock.muted)}
              className={`rounded-md border px-2 py-1 text-xs font-semibold transition ${
                clock.muted
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              {clock.muted ? 'Muted' : 'Click'}
            </button>
            <input
              type="range"
              aria-label="Click volume"
              min={0}
              max={1}
              step={0.05}
              value={clock.volume}
              onChange={(e) => clock.setVolume(Number(e.target.value))}
              className="w-20 accent-emerald-400"
            />
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:bg-slate-800 hover:text-slate-100"
          >
            {settingsOpen ? 'Hide Audio' : 'Audio & Latency'}
          </button>
        </div>
      </div>

      {/* Collapsible Audio Output & Latency Settings */}
      {settingsOpen && (
        <div className="grid gap-4 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs md:grid-cols-2">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <label
                htmlFor="audio-output-select"
                className="font-semibold uppercase tracking-wider text-slate-400"
              >
                Audio Output (V51 USB)
              </label>
              <button
                type="button"
                onClick={() => void clock.refreshAudioOutputs()}
                className="text-[11px] text-sky-400 hover:underline"
              >
                Refresh
              </button>
            </div>
            <select
              id="audio-output-select"
              value={clock.sinkId}
              disabled={!clock.supportsSetSinkId}
              onChange={(e) => void clock.setSinkId(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none disabled:opacity-50"
            >
              <option value="">System Default</option>
              {clock.audioOutputs.map((out) => (
                <option key={out.deviceId} value={out.deviceId}>
                  {out.label}
                  {isPreferredAudioOutput(out.label) ? ' ★' : ''}
                </option>
              ))}
            </select>
            {!clock.supportsSetSinkId && (
              <p className="text-[11px] text-amber-300/90">
                This browser does not support <code>AudioContext.setSinkId()</code>. Route audio to
                V51 via system sound settings or use Chrome/Edge/Brave.
              </p>
            )}
            {clock.sinkError && <p className="text-[11px] text-rose-300">{clock.sinkError}</p>}
            <p className="text-[11px] text-slate-500">
              Default mode keeps your V51 permanently on <span className="font-mono">INTERNAL</span>{' '}
              sync (zero menu switching).
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <span className="font-semibold uppercase tracking-wider text-slate-400">
              Latency Compensation
            </span>
            <div className="flex items-center justify-between rounded-md border border-slate-800 bg-slate-900/70 px-3 py-2 font-mono tabular-nums">
              <span className="text-slate-400">Auto (base + output):</span>
              <span className="font-semibold text-emerald-300">
                {clock.autoLatencyMs.toFixed(1)} ms
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="manual-offset-input" className="text-slate-300">
                Manual Offset (ms)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="manual-offset-input"
                  type="number"
                  min={-100}
                  max={100}
                  step={1}
                  value={clock.manualOffsetMs}
                  onChange={(e) => clock.setManualOffsetMs(Number(e.target.value))}
                  className="w-20 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-right font-mono text-xs text-slate-100 tabular-nums focus:border-sky-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => clock.setManualOffsetMs(0)}
                  className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
                >
                  Reset
                </button>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              No calibration wizard required. Use manual offset only if fine-tuning feel.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

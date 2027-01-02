# Code Style Guide

Consistent conventions across all sessions and milestones.

## TypeScript

- Strict mode is mandatory (`strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`).
- Prefer explicit union types and discriminated unions (e.g., `MidiEvent` keyed on `type`) over loose records or `any`.
- Never use `any`; prefer `unknown` with narrowing guards.
- Because `noUncheckedIndexedAccess` is enabled, always guard array/index lookups rather than assuming non-undefined.
- Use `import type` for type-only imports (keeps pure layers clean and tree-shakeable).
- Export public module APIs through each module's `index.ts` barrel file.

## Architecture & Module Purity

- Keep `src/core/timing/**` and `src/core/notation/**` 100% pure: deterministic functions over plain data, zero browser globals, zero I/O, zero clocks (`Date.now()` / `performance.now()`). Pass timestamps explicitly as arguments (`src/core/notation/**` may import types only from `src/core/clock`).
- Keep all hardware/browser APIs inside thin adapter files (`webMidiTransport.ts`, `webAudioClock.ts`, `midiClockOut.ts`, `midiClockIn.ts`, `drumSynth.ts`, `indexedDbSessionStore.ts`, `localStorageSettingsStore.ts`).
- UI components in `src/ui/**` receive typed view-models and callbacks from `src/app/` hooks; they never talk to Web MIDI, Web Audio, or IndexedDB directly.
- Chart and notation components in `src/ui/charts/` and `src/ui/notation/` accept pure pre-computed data (`HistogramData`, `DriftPoint[]`, `DrumBar`) so visual libraries remain swappable.

## Naming & Formatting

- Files: `camelCase.ts` for modules/hooks/utilities, `PascalCase.tsx` for React components, `*.test.ts` co-located beside the source file under test.
- Prettier rules: `semi: true`, `singleQuote: true`, `trailingComma: 'all'`, `printWidth: 100`.
- ESLint flat config (`eslint.config.js`) enforces both code quality and module import boundaries. Do not disable `no-restricted-imports` or `no-restricted-globals` without updating `docs/ARCHITECTURE.md` and `docs/PLAN.md`.

## Testing (Vitest)

- Run tests in Node (`environment: 'node'`) with zero hardware requirements.
- Test `src/core/midi` against real recorded byte sequences from `docs/HARDWARE_V51.md` (including `CC#88` pairing, `CC#4` hi-hat state, `Poly Aftertouch` filtering, and `0xF8`/`0xFA`/`0xFC`/`0xFE`).
- Test `src/core/timing` with synthetic hit streams covering exact hits, uniform early/late bias, high-jitter fills, straight vs. triplet auto-detection, wrap-around/outlier boundaries, and empty inputs.
- Test `src/core/notation` purely in Node covering PAS voice mapping, bitmask spelling invariants across `3/4, 4/4, 5/4, 6/8`, rolling window settling/freeze logic, whole-bar rests, and `[unknown]` fallbacks.
- Use `MockMidiTransport`, `TakeReplayMidiTransport` / `CompositeMidiTransport` (and fake IndexedDB in M5) rather than mocking internal implementation details.

## UI, CSS Modules & Semantic Theme Tokens

- Style components using Vite's built-in **CSS Modules** (`ComponentName.module.css` co-located beside `ComponentName.tsx`) with semantic class names.
- Define all colors, surfaces, borders, text hierarchy, accents, statuses, timing feedback, instrument group colors, typography, radii, shadows, and transitions as semantic CSS custom properties in [src/styles/tokens.css](../src/styles/tokens.css) under `:root, [data-theme='dark']`.
- Never hardcode hex/rgb/hsl palette values inside component `*.module.css` files or JSX; reference `var(--color-...)` tokens so switching themes (`dark`, `light`, `high-contrast`) only requires changing `data-theme` on `<html>`.
- Reserve inline `style={{ ... }}` strictly for dynamic runtime values (e.g., meter bar widths or computed positions).
- Default to **Nordic Studio** dark mode (`#10151c` canvas) with crisp tabular numerals (`font-variant-numeric: tabular-nums`) for BPM, ms, velocities, and note numbers.
- Keep the **Live Practice View** uncluttered and readable from several feet behind the kit: large beat indicator, clear early/late color coding, and a single aggregated live histogram.
- Keep debug tooling (MIDI Inspector, Learn drawer, Audio & Latency settings) collapsible so it stays out of the way during normal practice.

## Git Commits

- Commit after each completed milestone (or cohesive verified slice).
- Use conventional commits scoped to the milestone or module:
  - `chore(m0): scaffold project-local toolchain, lint boundaries, and living docs`
  - `feat(m1): add core MIDI module and live raw MIDI monitor UI`
- Never commit `.tools/`, `node_modules/`, or `dist/`.

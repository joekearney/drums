# AGENTS.md — Repository Guide for Coding Sessions

Welcome to **Drums — Timing Coach**, a local-first, zero-backend browser webapp (TypeScript + React + Vite + CSS Modules + Vitest) for practicing drumming timing accuracy with a **Roland TD516 (V51 module)** over USB-C Web MIDI.

## Required Reading (Start of Every Session)

Before planning or editing code, read these living documents:

1. [docs/PLAN.md](docs/PLAN.md) — Iterative milestone roadmap (M0–M6 + M7–M10), status checklist, and Architecture Decision Records (ADRs).
2. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Module dependency graph, ESLint-enforced boundaries, TypeScript interface contracts, and storage schemas.
3. [docs/STYLE_GUIDE.md](docs/STYLE_GUIDE.md) — TypeScript strictness, pure-core testing rules, CSS Modules + semantic theme token conventions, chart isolation, and git commit conventions.
4. [docs/HARDWARE_V51.md](docs/HARDWARE_V51.md) — Empirical Roland TD516 / V51 MIDI note map, CC table, `Poly Aftertouch` behavior, and verified Clock Sync findings.
5. [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — GitHub Pages deployment setup (`drums.joekearney.ch` canonical + `.co.uk` 301 redirect, `.github/workflows/deploy.yml`, `public/CNAME`).
6. [docs/STANDALONE_DESKTOP.md](docs/STANDALONE_DESKTOP.md) — macOS desktop app plan of record (single-repo Tauri v2 + `crates/drums-engine/` CoreAudio/CoreMIDI on shared `mach_absolute_time`, location-independent HTTP `MediaStemService`, Desktop M1–M3 roadmap, and Scarlett 16i16 Focusrite Control 2 setup).
7. [docs/NOTATION.md](docs/NOTATION.md) — Played-rhythm drum notation design (VexFlow v5 + Leland SMuFL, pure bitmask speller, `[unknown]` fallbacks; Post-Take M10a & Live-ish M10b implemented, MusicXML M10c planned).
8. [docs/ADAPTIVE_PLACEMENT.md](docs/ADAPTIVE_PLACEMENT.md) — Adaptive phase-continuous beat placement (3-state Viterbi DP), drift-tolerant notation gating, tempo-drift segment detection & drift-compensated pocket analysis, bug fixes, and `DEMO_TAKE` empirical results.
9. [docs/DRUMLESS_AND_BEATMAP.md](docs/DRUMLESS_AND_BEATMAP.md) — Empirical research & architecture reference for Apple Silicon GPU stem extraction (`soxr_hq` + `BS-Roformer-SW native_fp16`), `Beat This!` + `Drift-Guard` beat mapping, Click Approval UX, `BeatMapV1`, and Phase B Gen10 `DrumsHub` / Plex design.
10. [docs/DRUMLESS_IMPLEMENTATION_PLAN.md](docs/DRUMLESS_IMPLEMENTATION_PLAN.md) — Handoff-ready Phase A implementation plan (`I1`–`I6`, local macOS only, no Gen10/Plex yet).
11. [docs/LOOPBACK_IMPLEMENTATION_PLAN.md](docs/LOOPBACK_IMPLEMENTATION_PLAN.md) — Planned macOS loopback audio capture, live buffered drumless streaming, and retroactive save-to-library roadmap (`L1`–`L3`).
12. [docs/PLEX_IMPLEMENTATION_PLAN.md](docs/PLEX_IMPLEMENTATION_PLAN.md) — Handoff-ready Phase B1 Direct Desktop Plex integration plan (`P0`–`P3`, Rust/Tauri only, PIN OAuth + Tailscale/manual URL, Search + Artist/Album/Track browsing, strict simple-file guard).

## Mandatory Documentation Maintenance

Every session that finishes a milestone, changes a module contract, makes a new design decision, or learns something new about the V51 hardware **must update the corresponding docs** before committing:

- Update milestone checkboxes and add/amend ADRs in `docs/PLAN.md`.
- Update interfaces, diagrams, or schemas in `docs/ARCHITECTURE.md`.
- Record newly observed MIDI notes, CCs, or firmware quirks in `docs/HARDWARE_V51.md`.
- Update conventions in `docs/STYLE_GUIDE.md` if new repo-wide patterns are introduced.

## Project-Local Toolchain (Zero Global Installs)

Node.js LTS (`v26.15.1`) lives locally inside `.tools/node/` (gitignored). Always invoke node/npm/npx through `./scripts/dev`:

```bash
# One-time setup (downloads pinned Node.js LTS + verifies SHA-256)
./scripts/setup-node.sh
./scripts/dev npm install

# Daily workflow
./scripts/dev npm run dev          # Vite dev server at http://127.0.0.1:5173
./scripts/dev npm run lint         # ESLint + strict module-boundary checks
./scripts/dev npm run typecheck    # tsc --noEmit (strict mode)
./scripts/dev npm test             # Vitest unit tests (node environment)
./scripts/dev npm run build        # Typecheck + production Vite bundle
./scripts/dev npm run format       # Prettier write
./scripts/dev npm run format:check # Prettier check
```

## Module Boundary Summary (Enforced by ESLint)

- `src/core/**` must never import `react`, `react-dom`, `src/ui/**`, `src/app/**`, or `src/platform/**`.
- `src/core/timing/**` is 100% pure TypeScript (no DOM/Web API globals, no `midi`/`clock`/`storage` imports).
- `src/core/notation/**` is 100% pure TypeScript (no DOM/Web API globals, no `midi`/`storage` imports; type-only `TimeSignature` from `src/core/clock`).
- `src/core/kit/**` must not import `clock`, `timing`, or `storage`.
- `src/platform/**` is the runtime composition root wiring concrete I/O adapters; it must not import `src/ui/**` or `src/app/**`.
- `src/app/**` must obtain concrete browser adapters (`WebMidiTransport`, `WebAudioClock`, `WebAudioDrumSynth`, `IndexedDbSessionStore`, `LocalStorageSettingsStore`, `defaultSettingsStore`, `load*`/`save*Preferences`) via `usePlatform()`, never import or instantiate them directly.
- `src/ui/**` must consume `src/app/` hooks/controllers and public types — never `src/platform/**` or concrete I/O adapters (`webMidiTransport`, `indexedDb*`, `webAudioClock`, `midiClock*`, `drumSynth*`).

## Verification Gate

Before committing any milestone:

```bash
./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build
```

All four commands must pass cleanly. Commit after each completed milestone using conventional commits (`chore(m0): ...`, `feat(m1): ...`).

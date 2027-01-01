# Drums — Timing Coach

A local-first, zero-backend webapp for practicing drumming timing accuracy with a **Roland TD516 (V51 module)** connected via USB-C Web MIDI.

## Browser & Hardware Setup

- Use a Chromium-based browser (**Chrome, Edge, or Brave**) for full Web MIDI and Web Audio support.
- On the Roland V51 module, enable MIDI transmission:
  **`[SETUP]` → `SYSTEM MIDI` → `[F1] BASIC` → `MIDI Tx/Rx Sw = ON`**

## Quickstart (Project-Local Node.js)

No global Node.js install is required. Everything runs from `.tools/node/` (gitignored):

```bash
# 1. Install pinned project-local Node.js LTS (v26.15.1)
./scripts/setup-node.sh

# 2. Install dependencies
./scripts/dev npm install

# 3. Start the dev server (http://127.0.0.1:5173)
./scripts/dev npm run dev
```

### Verification Commands

```bash
./scripts/dev npm run lint
./scripts/dev npm run typecheck
./scripts/dev npm test
./scripts/dev npm run build
```

## Documentation

- [AGENTS.md](AGENTS.md) — Guide for future coding sessions & verification workflow
- [docs/PLAN.md](docs/PLAN.md) — Iterative milestone plan (M0–M10) & architecture decision records
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Module boundaries, contracts & storage schema
- [docs/STYLE_GUIDE.md](docs/STYLE_GUIDE.md) — Coding, testing, UI & commit conventions
- [docs/HARDWARE_V51.md](docs/HARDWARE_V51.md) — Verified Roland TD516 / V51 MIDI & Clock reference
- [docs/NOTATION.md](docs/NOTATION.md) — Played-rhythm drum notation (VexFlow v5 + Leland SMuFL, pure bitmask speller, M10a/M10b)
- [docs/ADAPTIVE_PLACEMENT.md](docs/ADAPTIVE_PLACEMENT.md) — Adaptive beat placement (3-state Viterbi DP), drift-tolerant notation, target presets & pocket reference mode
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — GitHub Pages deployment guide (`drums.joekearney.ch` canonical + `.co.uk` 301 redirect)
- [docs/STANDALONE_DESKTOP.md](docs/STANDALONE_DESKTOP.md) — Deferred Tauri + native CoreAudio & multi-channel Scarlett 16i16 routing plan

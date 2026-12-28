# Deployment — GitHub Pages

> **Status:** Deferred (to be configured after core milestones M1–M6 are ready). Local development runs at `http://127.0.0.1:5173`.

## Overview & Feasibility

Yes — **GitHub Pages is an ideal host** for this project:

- The app compiles to a 100% static Vite bundle (`dist/`) with zero backend or server-side runtime.
- GitHub Pages provides automatic **HTTPS** (Let's Encrypt), satisfying browser secure-context requirements for:
  - Web MIDI API (including opt-in SysEx)
  - Web Audio API (`AudioContext.setSinkId()`)
  - `IndexedDB` and `localStorage`
  - Future Google Drive OAuth2 PKCE (M8)

## Custom Domains (`drums.joekearney.co.uk` & `drums.joekearney.ch`)

GitHub Pages supports **one custom domain per repository**. The cleanest setup is to pick **one canonical domain** and redirect the second to it:

| Role | Domain | Configuration |
| :--- | :--- | :--- |
| **Canonical** | `drums.joekearney.co.uk` | `public/CNAME` + DNS `CNAME` → `joekearney.github.io` + **Enforce HTTPS** in GitHub Pages settings |
| **Redirect** | `drums.joekearney.ch` | HTTPS **301 redirect** (`https://drums.joekearney.ch/*` → `https://drums.joekearney.co.uk/$1`) at the DNS/edge provider (e.g., Cloudflare Redirect Rule or registrar HTTPS redirect) |

*(Swap the roles if you prefer `.ch` as the canonical domain.)*

### Why a Canonical Redirect Matters (vs. Two Separate Origins)

- **Unified local data:** `IndexedDB` (saved takes) and `localStorage` (kit profiles, MIDI Learn overrides, settings) are strictly origin-scoped. Redirecting `.ch` → `.co.uk` prevents split data between domains.
- **Single permission grant:** Browser Web MIDI / SysEx permissions are granted per origin.
- **Simpler OAuth2 (M8):** Google Cloud OAuth2 only needs one production authorized JavaScript origin / redirect URI.

## Build & GitHub Actions Setup (When Ready)

1. **Vite base path:** Keep `base: '/'` in `vite.config.ts` (a custom subdomain serves at the root path `/`).
2. **Custom domain file:** Create `public/CNAME` containing only the canonical hostname (Vite automatically copies `public/` into `dist/`):

   ```text
   drums.joekearney.co.uk
   ```

3. **GitHub repository settings:** Under **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions** and enable **Enforce HTTPS** once DNS propagates.
4. **Workflow (`.github/workflows/deploy.yml`):**

   ```yaml
   name: Deploy to GitHub Pages

   on:
     push:
       branches: [main]
     workflow_dispatch:

   permissions:
     contents: read
     pages: write
     id-token: write

   concurrency:
     group: pages
     cancel-in-progress: true

   jobs:
     build:
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v4
         - uses: actions/setup-node@v4
           with:
             node-version: '22.14.0'
             cache: npm
         - run: npm ci
         - run: npm run lint
         - run: npm run typecheck
         - run: npm test
         - run: npm run build
         - uses: actions/upload-pages-artifact@v3
           with:
             path: dist

     deploy:
       needs: build
       runs-on: ubuntu-latest
       environment:
         name: github-pages
         url: ${{ steps.deployment.outputs.page_url }}
       steps:
         - id: deployment
           uses: actions/deploy-pages@v4
   ```

5. **SPA routing note:** The app uses zero-dependency path-based routing (`/` · `/simulate/:takeId` · `/history` · `/history/:takeId` · `/history/:takeId/dynamics` · `?bar=N`). `vite.config.ts` sets `base: '/'` and automatically copies `dist/index.html` to `dist/404.html` on build so GitHub Pages serves the SPA shell for deep links and refreshes.

## Future Milestone Notes on HTTPS

- **M8 — Google Drive Sync:** Register `https://drums.joekearney.co.uk` (production) and `http://127.0.0.1:5173` (local dev) as authorized JavaScript origins in the Google Cloud OAuth2 client configuration.
- **M9 — Plex Backing Tracks:** Because GitHub Pages serves over HTTPS, browsers block mixed-content HTTP requests to local Plex servers. Connect via Plex's built-in `*.plex.direct` HTTPS URL (or a TLS reverse proxy) with appropriate CORS headers.

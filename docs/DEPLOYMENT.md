# Deployment — GitHub Pages

> **Status:** Configured — GitHub Pages (`https://drums.joekearney.ch`) via `.github/workflows/deploy.yml` and `public/CNAME`. Local development runs at `http://127.0.0.1:5173`.

## Overview & Feasibility

Yes — **GitHub Pages is an ideal host** for this project:

- The app compiles to a 100% static Vite bundle (`dist/`) with zero backend or server-side runtime.
- GitHub Pages provides automatic **HTTPS** (Let's Encrypt), satisfying browser secure-context requirements for:
  - Web MIDI API (including opt-in SysEx)
  - Web Audio API (`AudioContext.setSinkId()`)
  - `IndexedDB` and `localStorage`
  - Future Google Drive OAuth2 PKCE (M8)

## Custom Domains (`drums.joekearney.ch` & `drums.joekearney.co.uk`)

GitHub Pages supports **one custom domain per repository**. The cleanest setup is to pick **one canonical domain** and redirect the second to it:

| Role          | Domain                   | Configuration                                                                                                                                               |
| :------------ | :----------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Canonical** | `drums.joekearney.ch`    | `public/CNAME` + Cloudflare `CNAME` (`drums` → `joekearney.github.io`, **DNS only**) + **Enforce HTTPS** in GitHub Pages settings                           |
| **Redirect**  | `drums.joekearney.co.uk` | Cloudflare proxied `AAAA` (`drums` → `100::`) + **Single Redirect Rule** (`301` redirect to `https://drums.joekearney.ch` preserving path and query string) |

### Why a Canonical Redirect Matters (vs. Two Separate Origins)

- **Unified local data:** `IndexedDB` (saved takes) and `localStorage` (kit profiles, MIDI Learn overrides, settings) are strictly origin-scoped. Redirecting `.co.uk` → `.ch` prevents split data between domains.
- **Single permission grant:** Browser Web MIDI / SysEx permissions are granted per origin.
- **Simpler OAuth2 (M8):** Google Cloud OAuth2 only needs one production authorized JavaScript origin / redirect URI.

## One-Time Setup Checklist

### 1. Cloudflare (`joekearney.ch` zone — canonical)

- Add a **`CNAME`** record:
  - **Name:** `drums`
  - **Target:** `joekearney.github.io`
  - **Proxy status:** **DNS only (grey cloud)** — required so GitHub Pages can validate DNS and provision/renew its Let's Encrypt TLS certificate for **Enforce HTTPS**.

### 2. Cloudflare (`joekearney.co.uk` zone — 301 redirect)

- Add a placeholder **`AAAA`** record so the Cloudflare edge handles requests for the subdomain:
  - **Name:** `drums`
  - **IPv6 address:** `100::`
  - **Proxy status:** **Proxied (orange cloud)** — required so the Redirect Rule executes.
- Ensure **SSL/TLS → Edge Certificates → Always Use HTTPS** is enabled.
- Create a **Single Redirect Rule** under **Rules → Overview → Redirect Rules → Create rule**:
  - **Rule name:** `Redirect drums.joekearney.co.uk to .ch`
  - **When incoming requests match:** Custom filter expression: `(http.host eq "drums.joekearney.co.uk")`
  - **Then → Type:** Dynamic
  - **Expression:** `concat("https://drums.joekearney.ch", http.request.uri.path)`
  - **Status code:** `301`
  - **Preserve query string:** **Checked**

### 3. GitHub Repository (`Settings → Pages`)

- Under **Build and deployment → Source**, select **GitHub Actions**.
- Under **Custom domain**, enter `drums.joekearney.ch` and click **Save** _(with GitHub Actions as the source, `public/CNAME` in the artifact alone does not set the repository's Custom domain setting; it must be saved here)_.
- Wait for the DNS check to pass and the TLS certificate to be issued, then check **Enforce HTTPS**.

## Build & GitHub Actions Setup

1. **Vite base path:** `base: '/'` in `vite.config.ts` (a custom subdomain serves at the root path `/`).
2. **Custom domain file:** `public/CNAME` contains only the canonical hostname (Vite automatically copies `public/` into `dist/`):

   ```text
   drums.joekearney.ch
   ```

3. **Workflow (`.github/workflows/deploy.yml`):**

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
     cancel-in-progress: false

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

4. **SPA routing note:** The app uses zero-dependency path-based routing (`/` · `/simulate/:takeId` · `/history` · `/history/:takeId` · `/history/:takeId/dynamics` · `?bar=N`). `vite.config.ts` sets `base: '/'` and automatically copies `dist/index.html` to `dist/404.html` on build so GitHub Pages serves the SPA shell for deep links and refreshes.

## Post-Push Verification

After pushing to `main` and confirming the **Deploy to GitHub Pages** workflow succeeds:

- **Canonical live view:** `https://drums.joekearney.ch/` loads cleanly.
- **History deep link & query param:** `https://drums.joekearney.ch/history/demo-semiquaver-100-bpm` and `https://drums.joekearney.ch/history/demo-semiquaver-100-bpm?bar=6` load directly and survive hard refresh.
- **Simulation deep link:** `https://drums.joekearney.ch/simulate/demo-semiquaver-100-bpm` loads directly, stays armed without auto-starting, and survives hard refresh.
- **301 redirects:** `https://drums.joekearney.co.uk/` and `https://drums.joekearney.co.uk/history/demo-semiquaver-100-bpm?bar=6` return `301` redirecting to `https://drums.joekearney.ch/...` with path and query string preserved.

## Future Milestone Notes on HTTPS

- **M8 — Google Drive Sync:** Register `https://drums.joekearney.ch` (production) and `http://127.0.0.1:5173` (local dev) as authorized JavaScript origins in the Google Cloud OAuth2 client configuration.
- **M9 — Plex Backing Tracks:** Because GitHub Pages serves over HTTPS, browsers block mixed-content HTTP requests to local Plex servers. Connect via Plex's built-in `*.plex.direct` HTTPS URL (or a TLS reverse proxy) with appropriate CORS headers.

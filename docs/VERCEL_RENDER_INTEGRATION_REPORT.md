# Vercel Frontend ↔ Render Backend Integration Report

**Date:** 2026-12-26  
**Repository:** `Subodh-17/Blueledger`  
**Base Branch:** `integration/final-release` (`05fdf6b2b232252bfcde7aee5210de4a57bf44c3`)  
**Working Branch (unmerged):** `feat/connect-render-backend` (`E:\Projects\blueledger-render-connect`)  
**Target Render Backend:** `https://blueledger-backend-ihtb.onrender.com`  
**Target Vercel Production Domain:** `https://blueledger-nine.vercel.app`  
**Vercel Project:** `subodhs-projects-c39a0359/blueledger` (`prj_AyqB95uMHWuuuOAVBWAepla0nnZA`, Hobby plan)  
**Vercel Preview Deployed (NOT promoted):** `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` (`dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`)

---

## Overall Verdict

**BLOCKED BY RENDER BACKEND (`HTTP 502` / `x-render-routing: no-deploy`) — DO NOT MERGE OR PROMOTE TO PRODUCTION.**

The Vercel frontend integration changes are implemented, verified locally, deployed to an isolated Vercel preview, and verified in real headless Google Chrome (zero CSP violations, zero mixed-content issues, exact cross-origin requests fired to `https://blueledger-backend-ihtb.onrender.com`). However, live end-to-end verification (CORS preflight, login, session handling, authenticated API calls) is blocked because Render currently has no active deployment serving `https://blueledger-backend-ihtb.onrender.com`.

---

## 1. Repository Changes Implemented (`feat/connect-render-backend`)

| File | Change | Purpose |
|---|---|---|
| `frontend/js/config.js` | Created | Defines `window.__API_BASE__ = "https://blueledger-backend-ihtb.onrender.com";` on hosted non-local origins (`blueledger-nine.vercel.app`, Vercel previews). Leaves `window.__API_BASE__` unset on `localhost`, `127.0.0.1`, `::1`, and `[::1]` so local dev and local E2E runs stay on same-origin `/api` (matching Express's `connect-src 'self'`). |
| `frontend/index.html` | Updated | Loads `<script src="js/config.js"></script>` synchronously before `<script type="module" src="js/app.js"></script>`. |
| `frontend/sw.js` | Updated | Adds `"js/config.js"` to `SHELL` and bumps `CACHE` from `bcmrv-shell-v3` to `bcmrv-shell-v4` so cached shells stay consistent. |
| `vercel.json` | Updated | Changes only CSP `connect-src 'self'` → `connect-src 'self' https://blueledger-backend-ihtb.onrender.com`. All 7 security headers, `functions`, `rewrites`, `outputDirectory`, `cleanUrls`, and `trailingSlash` are preserved unchanged. |
| `scripts/check-frontend.js` | Updated | Permits `https://blueledger-backend-ihtb.onrender.com` strictly inside `js/config.js` so CI's `frontend:check` passes without weakening the external-origin guard for any other frontend JS file. |

### Notes on Unchanged Files Checked
- **`frontend/js/api.js`:** Already reads `window.__API_BASE__`, validates `https:` via `sanitizeApiBase()`, prefixes every `fetch()`, `XMLHttpRequest` upload, and `blobUrl()` call with `${getApiBase()}/api`, and uses `Authorization: Bearer <token>` from `sessionStorage` (no cookie credentials required). All frontend API calls go through `frontend/js/api.js`.
- **`backend/src/app.js` & `backend/src/config.js`:** No backend changes made. `app.use(cors({ origin: cfg.corsOrigins }))` parses comma-separated `CORS_ORIGINS` (forbidding `*` in production) and reflects requested headers including `authorization`, `content-type`, and `idempotency-key`.
- **`render.yaml`:** Left unmodified per instructions ("Do not modify the Render backend unnecessarily"). **Flag:** `render.yaml:27` currently specifies `https://blueledger-sigma.vercel.app` (inactive previous deployment), not `https://blueledger-nine.vercel.app`.
- **`frontend/vercel.json`:** Unused when deploying from repo root with `"outputDirectory": "frontend"`; left unmodified. **Flag:** contains a legacy rewrite to inactive `https://blueledger-backend-k4rg.onrender.com/api/:path*`.
- **Root `.vercel/project.json` (main workspace):** References deleted project ID `prj_Vv6Z5PPK1GkFTXVCDvduo7nUpYb4`. Preview deployment explicitly targeted active project `blueledger` (`prj_AyqB95uMHWuuuOAVBWAepla0nnZA`) under scope `subodhs-projects-c39a0359`.

---

## 2. Verification Results

### A. Local & Static Checks

| Check | Result |
|---|---|
| `node scripts/check-frontend.js` | **PASS** — `27 files, 21 modules parsed, imports and assets resolved, no external origins or inline styles, contrast audit passed for 23 colour pairs.` |
| `vercel.json` JSON validation | **PASS** — valid JSON, 7 security headers preserved, CSP `connect-src` restricted to `'self' https://blueledger-backend-ihtb.onrender.com`. |
| `frontend/js/config.js` hostname matrix (`vm.runInNewContext`) | **PASS** — sets `https://blueledger-backend-ihtb.onrender.com` for `blueledger-nine.vercel.app` and `blueledger-preview-123.vercel.app`; leaves unset for `localhost`, `127.0.0.1`, `::1`, `[::1]`. |
| DB-free backend unit tests (`carbon.test.js`, `geo.test.js`, `proxy.test.js`) | **PASS** — `28/28` passed (run with temporary junction to `excellence/backend/node_modules`, removed before Vercel deploy). |
| `backend/tests/startup.test.js` | **BLOCKED (local infra)** — failed (`server did not become healthy`) because Docker Desktop is not running locally (`npipe:////./pipe/dockerDesktopLinuxEngine` unavailable). |

### B. Live Render Backend Probes (`curl`)

| Probe | HTTP Status | Key Headers / Evidence |
|---|---|---|
| `GET https://blueledger-backend-ihtb.onrender.com/health` | **502 Bad Gateway** | `x-render-routing: no-deploy`, `Server: cloudflare`, `rndr-id: 1836082d-cca1-47a2` |
| `GET https://blueledger-backend-ihtb.onrender.com/` | **502 Bad Gateway** | `x-render-routing: no-deploy`, `rndr-id: fb61b318-fed2-43a1` |
| `OPTIONS https://blueledger-backend-ihtb.onrender.com/api/config` (`Origin: https://blueledger-nine.vercel.app`) | **502 Bad Gateway** | `x-render-routing: no-deploy`, **no `Access-Control-Allow-Origin` header** |
| `GET https://blueledger-backend-k4rg.onrender.com/health` (legacy) | **404 Not Found** | `x-render-routing: no-server` |
| `GET https://blueledger-backend-646d.onrender.com/health` (from latest GitHub deployment on `05fdf6b`) | **404 Not Found** | `x-render-routing: no-server` (GitHub deployment status: `failure` then `inactive` at `2026-12-26T05:36:50Z`–`05:39:31Z`) |

### C. Current Vercel Production Probe (`https://blueledger-nine.vercel.app`, untouched)

| Probe | HTTP Status | Notes |
|---|---|---|
| `GET https://blueledger-nine.vercel.app/` | **200 OK** | Still serves previous CSP `connect-src 'self'` (unchanged; preview not promoted). |
| `GET https://blueledger-nine.vercel.app/health` | **503 Service Unavailable** | `{"status":"degraded","database":"unavailable","ts":"2026-12-26T06:26:32.856Z"}` |

### D. Vercel Preview Deployment & Real Browser Verification (`https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app`)

Deployed via `vercel deploy --project blueledger --scope subodhs-projects-c39a0359 --environment preview --yes --non-interactive --json`:
- Deployment ID: `dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`
- Status: `READY` (not aliased to production)
- Served `Content-Security-Policy`: `default-src 'self'; img-src 'self' blob: data: https://tile.openstreetmap.org; style-src 'self'; script-src 'self'; connect-src 'self' https://blueledger-backend-ihtb.onrender.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
- Served `/js/config.js`: `HTTP 200`, `application/javascript; charset=utf-8`
- Served `/index.html`: `<script src="js/config.js"></script>` precedes `<script type="module" src="js/app.js"></script>`
- All 6 other security headers intact (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `Permissions-Policy: geolocation=(self), camera=(self), microphone=()`).

**Real Headless Google Chrome Verification (CDP against preview URL):**
- `window.__API_BASE__`: `"https://blueledger-backend-ihtb.onrender.com"`
- Script order in DOM: `["js/config.js", "js/app.js"]`
- All preview static assets loaded with `HTTP 200` (including `/js/config.js`, `/js/app.js`, `/js/api.js`, `/css/app.css`, `/manifest.webmanifest`, all page modules, `/icon.svg`).
- Page rendered: `Sign in — Blue Carbon Registry` with zero uncaught JS exceptions.
- Automatic app request fired: `GET https://blueledger-backend-ihtb.onrender.com/api/config`.
- Explicit probe fired: `GET https://blueledger-backend-ihtb.onrender.com/health`.
- **CSP violations on page load (`spvBefore`):** `0` (`[]`).
- **CSP violations on Render requests (`spvAfterRender`):** `0` (`[]`).
- **CSP negative check (`fetch("https://example.com/")`):** **BLOCKED** (`violatedDirective: "connect-src"`, `blockedURI: "https://example.com/"`, `disposition: "enforce"`).
- **Mixed-content warnings:** `0` (`[]`).
- **CORS / backend result in browser:** Both Render requests failed with `net::ERR_FAILED` / `No 'Access-Control-Allow-Origin' header is present on the requested resource` because Render answered `502 Bad Gateway` (`x-render-routing: no-deploy`).

---

## 3. Verification Checklist Status

| Requirement | Status |
|---|---|
| `frontend/js/config.js` created with exact Render URL | **PASS** |
| `js/config.js` loaded before `js/app.js` in `frontend/index.html` | **PASS** |
| `vercel.json` CSP `connect-src` allows exact Render origin | **PASS** |
| Existing security headers, routes, API, auth preserved | **PASS** |
| Preview deployed to Vercel | **PASS** (`dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`) |
| No CSP violations or mixed-content errors in real Chrome | **PASS** (and negative CSP test passed) |
| Render `/health` returns 200 with connected DB | **BLOCKED** (`502 Bad Gateway`, `x-render-routing: no-deploy`) |
| Render `CORS_ORIGINS` confirmed to include `https://blueledger-nine.vercel.app` | **BLOCKED** (no Render CLI/API/dashboard access; `render.yaml` still lists `https://blueledger-sigma.vercel.app`) |
| CORS preflight passes for `https://blueledger-nine.vercel.app` (and preview URL) | **BLOCKED** (`502 Bad Gateway` from Render) |
| Login, session handling & authenticated API requests from Vercel preview | **BLOCKED** (Render backend unavailable) |
| Full DB-backed backend suite locally | **BLOCKED** (Docker Desktop not running; `28/28` DB-free unit tests passed) |
| Merge to `integration/final-release` / promote to production | **HELD** (not merged or promoted) |

---

## 4. Exact Actions Needed to Unblock

1. **Render dashboard (`blueledger-backend-ihtb`):**
   - No Render CLI/API/MCP access is available in this environment. Open the Render dashboard for `blueledger-backend-ihtb` and inspect why it returns `x-render-routing: no-deploy` (confirm there is a successful live deploy and check startup/build logs, `DATABASE_URL`, `JWT_SECRET`, `NODE_ENV=production`, and `PORT` health check at `/health`).
   - Confirm **`CORS_ORIGINS`** includes the exact production origin:
     ```
     https://blueledger-nine.vercel.app
     ```
     To test the Vercel preview deployment end-to-end as well (since `backend/src/app.js` uses an exact comma-separated allowlist with no wildcards in production), temporarily include:
     ```
     https://blueledger-nine.vercel.app,https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app
     ```
     (Remove the preview URL from `CORS_ORIGINS` after verification if you want production-only origins.)
2. **Optional repo config cleanup (after approval):**
   - Update `render.yaml:27` from `https://blueledger-sigma.vercel.app` to `https://blueledger-nine.vercel.app`.
   - Remove or update unused `frontend/vercel.json` (still points to dead `blueledger-backend-k4rg.onrender.com`).
3. **Re-verify before promoting:**
   - Re-run `GET /health` (`200`, `"database":"connected"`) and `OPTIONS /api/config` (`204`, `Access-Control-Allow-Origin`).
   - Re-run headless Chrome verification on the preview URL covering login, `sessionStorage` token persistence, authenticated API calls, zero CSP violations, and zero mixed-content warnings.
   - Only after those pass: merge `feat/connect-render-backend` into `integration/final-release` and promote the Vercel preview to `https://blueledger-nine.vercel.app`.

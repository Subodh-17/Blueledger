# BlueLedger Connection Audit

**Audit Date (UTC):** `2026-12-26T07:49Z`  
**Worktree:** `E:\Projects\blueledger-render-connect`  
**Branch:** `feat/connect-render-backend` (branched from `integration/final-release` @ `05fdf6b2b232252bfcde7aee5210de4a57bf44c3`)  
**Existing Integration Commit:** `e0cc2cf4d9fa85addb6b5a7a69b7120adf78f2f5`  
**Vercel Production (untouched):** `https://blueledger-nine.vercel.app` (`dpl_5TaeS5Q7y8euGrWG2Jb4smy7XMWW`)  
**Vercel Preview (not promoted):** `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` (`dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`)  
**Render Backend (live):** `https://blueledger-backend-ihtb.onrender.com` (user-reported service `srv-dcnld8uc6qcc73dp4kn0`, Free, Singapore, auto-deploy Off)

---

## 1. Git State & Existing Changes (`e0cc2cf`)

- Working branch `feat/connect-render-backend` sits directly on top of `integration/final-release` (`05fdf6b`).
- Prior integration commit `e0cc2cf` introduced:
  - `frontend/js/config.js` — sets `window.__API_BASE__ = "https://blueledger-backend-ihtb.onrender.com"` on any non-local hostname; leaves unset on `localhost`, `127.0.0.1`, `::1`, `[::1]`.
  - `frontend/index.html` — loads `js/config.js` synchronously before `<script type="module" src="js/app.js"></script>`.
  - `frontend/sw.js` — bumped cache to `bcmrv-shell-v4` and added `js/config.js` to `SHELL`.
  - `vercel.json` — narrowed CSP `connect-src` to `'self' https://blueledger-backend-ihtb.onrender.com`, preserving all 7 headers, rewrites, and function config.
  - `scripts/check-frontend.js` — added exact allowlist for `https://blueledger-backend-ihtb.onrender.com` scoped strictly to `frontend/js/config.js`.
  - `docs/VERCEL_RENDER_INTEGRATION_REPORT.md` — recorded initial preview deployment and post-CORS re-verification (uncommitted modification already present before this pass).
- No other worktrees or branches (`main`, `integration/final-release`, `upgrade/blueledger-hardening`, `fix/ledger-chain-integrity`) were modified.

---

## 2. Complete Request Flow Trace

```text
Browser
  └─> Vercel Frontend (https://blueledger-nine.vercel.app [after promote] | preview today)
        ├─ Loads index.html -> js/config.js -> js/app.js
        ├─ js/config.js sets window.__API_BASE__ = "https://blueledger-backend-ihtb.onrender.com"
        ├─ Localhost / 127.0.0.1 / ::1 / [::1] leaves window.__API_BASE__ unset -> same-origin /api
        └─ All API calls route through frontend/js/api.js:
              - sanitizeApiBase() enforces https: for non-local origins
              - Auth header: Authorization: Bearer <token> from sessionStorage ("bcr_token")
              - No cookies / credentials: include
              - Cross-origin fetch bypasses service worker (u.origin !== location.origin)
  └─> Render Backend (https://blueledger-backend-ihtb.onrender.com)
        ├─ Express app (backend/src/app.js)
        ├─ requestId -> structured access log -> cors({ origin: cfg.corsOrigins }) -> security headers -> json(1mb)
        ├─ GET /health -> SELECT 1 against PostgreSQL (200 ok / 503 degraded)
        ├─ GET /metrics -> METRICS_TOKEN or NCCR_ADMIN bearer JWT
        └─ /api -> rate limiter -> routes -> PostgreSQL (DATABASE_URL + SSL) -> JSON response
```

- Verified via `git grep` across `frontend/js/` that every single API call uses `api.get/post/put/patch/delete/upload/blobUrl` or `postIdempotent` from `frontend/js/api.js`.
- Verified there is **no silent mock-data fallback**: network or HTTP failures throw an error object (`{ network: true }` or `{ status, details, requestId }`) and display honest error states in the UI.
- Verified local development stays on same-origin `/api` (`frontend/js/config.js` verified across 6 hostnames in Node `vm`).

---

## 3. Issues Identified & Minimal Fixes Applied

| ID | File | Finding | Fix Applied (minimal) |
|---|---|---|---|
| F-1 | `frontend/sw.js` | Line 9 skipped `/api/` only (not `/health` or `/metrics`). Line 10 cached every GET response unconditionally, including `404`/`500`/`502`/`503` and opaque responses. | Bumped `CACHE` to `bcmrv-shell-v5`; skip `/api/`, `/health`, and `/metrics`; cache only when `r.ok && r.type === "basic"`. |
| F-2 | `render.yaml` | Line 12 had stale `region: oregon` (actual live service is Singapore). Line 27 had stale `CORS_ORIGINS: https://blueledger-sigma.vercel.app` (dead old deployment instead of `https://blueledger-nine.vercel.app`). | Updated `region: singapore` and `CORS_ORIGINS: https://blueledger-nine.vercel.app`. Kept `plan: free`, `autoDeploy: false`, `DATABASE_URL` (`sync: false`). |
| F-3 | `frontend/vercel.json` | Unused when deploying from repo root (`outputDirectory: "frontend"`), but still had rewrite to dead `blueledger-backend-k4rg.onrender.com` and `connect-src 'self'`. | Updated rewrite destination and CSP `connect-src` to `https://blueledger-backend-ihtb.onrender.com`. |
| F-4 | `frontend/js/api.js` | `blobUrl()` sent `authorization: Bearer null` when logged out, did not catch network failures cleanly (`{ network: true }`), and dropped `requestId` on non-2xx responses. | Conditionally attach `authorization` only when token exists; catch network failure with consistent error message; preserve `requestId` on thrown errors. |

### Documented (Not Changed — Out of Minimal Scope / Requires Owner Decision)
- **Root `.vercel/project.json` in `E:\Projects\blue-carbon-registry-mrv-v3-wip`** points to deleted project `prj_Vv6Z5PPK1GkFTXVCDvduo7nUpYb4`. Always pass `--project blueledger --scope subodhs-projects-c39a0359`.
- **Historical Render services** `blueledger-backend-646d` and `blueledger-backend-k4rg` return `404`; active backend is `blueledger-backend-ihtb.onrender.com`.
- **No Render CLI/API access** in this environment; Render dashboard state (`srv-dcnld8uc6qcc73dp4kn0`, `dep-dcnm4mm8bjmc73ftk6r0`, exact env-var list) cannot be queried directly from here.
- **Root `vercel.json` retains `api/index.js` serverless rewrites** (`/api/:path*`, `/health`, `/metrics`), harmless because hosted frontend calls Render directly via `window.__API_BASE__`, while local dev/fallback remains available.

---

## 4. Endpoint-to-Feature Matrix

| Frontend Module | Backend Endpoints | Auth Required | Live Probe Status (`2026-12-26`) |
|---|---|---|---|
| Public landing / verification (`verify.js`) | `GET /api/config`, `GET /api/public/registry`, `GET /api/public/verify/:code` | No | `200` / `200` / `404` (nonexistent ID) |
| Public chain/ledger status (`network.js`, `credits.js`) | `GET /api/chain/status`, `GET /api/public/transactions`, `GET /api/methodologies`, `GET /api/carbon/methodology` | No | `200` (`NOT_CONNECTED`) / `200` (empty) / `200` / `200` |
| Auth & session (`app.js`, `admin.js`) | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `POST /api/auth/change-password` | Mixed | Bad-creds login `401`; `/api/auth/me` `401` |
| Overview & search (`overview.js`, `app.js`) | `GET /api/overview`, `GET /api/tasks`, `GET /api/search` | Yes | All `401` unauthenticated |
| Projects (`projects.js`) | `GET/POST /api/projects`, `GET /api/projects/:id`, `PATCH /api/projects/:id/status`, `GET /api/organizations` | Yes | `401` unauthenticated |
| Field & records (`field.js`, `records.js`) | `GET/POST/PUT /api/records`, `POST /api/records/:id/{submit,start-review,anchor,decision,carbon-estimate}` | Yes | `401` unauthenticated |
| Evidence (`evidence.js`, `shared.js`) | `GET/POST /api/evidence`, `GET /api/evidence/:id/file`, `POST /api/evidence/:id/review` | Yes | `401` unauthenticated |
| Geospatial & species (`geo.js`) | `GET/PUT /api/records/:id/species`, `GET /api/geospatial/imports`, `GET /api/geospatial/imports/:id` | Yes | Not tested authenticated |
| Carbon & credits (`credits.js`) | `GET /api/carbon/calculations`, `POST /api/carbon/calculations/:id/{approve,issue}`, `GET /api/credits`, `GET /api/credits/:id`, `POST /api/credits/:id/:kind` (idempotent) | Yes | `401` unauthenticated |
| Disputes & cancellation (`disputes.js`) | `GET/POST /api/credits/:id/disputes`, `POST /api/disputes/:id/{start-review,decision,withdraw,resolve}`, `POST /api/credits/:id/cancel` (idempotent) | Yes | `401` unauthenticated |
| Governance & notifications (`governance.js`) | `GET/POST /api/methodologies/:v/review`, `GET/PUT/DELETE /api/settings`, `GET /api/settings/history`, `GET/POST /api/chain/roles`, `POST /api/chain/admin/propose`, `GET/POST /api/notifications`, `GET/POST /api/projects/:id/determinations`, `POST /api/determinations/:id/review` | Yes | `401` unauthenticated |
| Reports (`reports.js`) | `GET /api/reports/registry`, CSV `blobUrl` export | Yes | Not tested authenticated |
| Admin & audit (`admin.js`, `network.js`) | `GET/POST/PATCH /api/users`, `POST /api/users/:id/chain-role`, `GET /api/admin/stats`, `GET /api/system/status`, `GET /api/system/consistency`, `POST /api/system/reconcile`, `GET /api/chain/operations`, `GET /api/audit`, `GET /api/audit/verify`, `GET /metrics` | Yes (Admin) | All probed admin endpoints `401` unauthenticated |

Authenticated end-to-end workflows (login, writes, RBAC checks, reports, evidence upload) remain **unverified on live Render** because no authorized test account exists yet and production has `0` seeded records.

# BlueLedger Security Verification

**Review Date (UTC):** `2026-12-26T07:49Z`  
**Scope:** `E:\Projects\blueledger-render-connect` (`feat/connect-render-backend`), live Render backend (`https://blueledger-backend-ihtb.onrender.com`), Vercel preview (`https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app`), Vercel production (`https://blueledger-nine.vercel.app`).

---

## 1. Security Control Checklist

| Control | Status | Evidence |
|---|---|---|
| CORS origin allowlist | **PASS** | Exact match for `https://blueledger-nine.vercel.app` and `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app`; `https://example.com` receives no `access-control-allow-origin`; no wildcard `*`; no `access-control-allow-credentials`. `backend/src/config.js:9` forbids `*` in production. |
| Content-Security-Policy (CSP) | **PASS** | `vercel.json` (and updated `frontend/vercel.json`) enforce `default-src 'self'; img-src 'self' blob: data: https://tile.openstreetmap.org; style-src 'self'; script-src 'self'; connect-src 'self' https://blueledger-backend-ihtb.onrender.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`. Headless Chrome actively blocked `fetch("https://example.com/")`. |
| Other HTTP security headers | **PASS** | All 7 headers preserved: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cross-Origin-Opener-Policy: same-origin`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `Permissions-Policy: geolocation=(self), camera=(self), microphone=()`, `Content-Security-Policy`. Express sets `app.disable("x-powered-by")`. |
| Auth enforcement on protected routes | **PASS** | 20/20 probed protected endpoints (including `/metrics`, `/api/auth/me`, `/api/admin/stats`, `/api/audit`, `/api/users`, `/api/settings`, `/api/credits`, `/api/records`) returned HTTP `401` unauthenticated. |
| Bad-credentials login handling | **PASS** | `POST /api/auth/login` returned generic `401 {"error":"Invalid email or password","requestId":"..."}` with no stack trace and no email-existence oracle. |
| Production demo shortcuts disabled | **PASS** | `GET /api/config` returned `"referenceAccounts": null`. |
| Error sanitization | **PASS** | Malformed JSON → `400 {"error":"Malformed JSON body","requestId":"..."}`; unknown API route → `404 {"error":"Route not found"}`; unknown verify ID → `404` generic message. `backend/src/app.js:45-55` logs stacks server-side only. |
| Secret hygiene in repo & diff | **PASS** | `SECRET_SCAN_e0cc2cf: CLEAN`, `SECRET_SCAN_05fdf6b: CLEAN`. `DATABASE_URL` marked `sync: false` in `render.yaml`; `JWT_SECRET` generated server-side; `backend/src/config.js:12,18` enforces `JWT_SECRET` length ≥ 32 in production. |
| Browser token storage & mixed content | **PASS** | JWT stored in `sessionStorage` (`bcr_token`), cleared on tab close and logout. `sanitizeApiBase()` enforces `https:` on non-local origins. Zero mixed-content warnings in headless Chrome. |
| Service-worker sensitive caching | **PASS (fixed locally)** | `frontend/sw.js` updated to `bcmrv-shell-v5`: skips `/api/`, `/health`, `/metrics`, non-`GET`, and cross-origin requests; caches only `r.ok && r.type === "basic"`. |
| Cold-start / failure honesty | **PASS** | Frontend shows honest error state with `requestId` (no silent mock-data fallback). `api.js` `blobUrl()` now handles network errors cleanly and omits `Bearer null` when unauthenticated. |

---

## 2. Residual Security Findings & Risk Notes

| Severity | Finding | Location | Recommendation |
|---|---|---|---|
| **Medium** | PostgreSQL TLS disables certificate verification (`ssl: { rejectUnauthorized: false }`) for non-localhost `DATABASE_URL` strings. | `backend/src/config.js:28`, `database/migrate.js:23` | Acceptable only if the managed pooler CA is unavailable; preferably load the provider CA bundle and set `rejectUnauthorized: true`. |
| **Low** | Express `cors` middleware reflects `access-control-allow-methods` and `access-control-allow-headers` on `OPTIONS` even when `origin` is rejected (`ACAO` is omitted, so browsers still block). | `backend/src/app.js:25` | Optional hardening: return `403` or omit CORS headers for disallowed origins via a custom origin callback. |
| **Low** | Ephemeral disk on Render Free loses `UPLOAD_DIR` evidence files on restart/redeploy. | `render.yaml`, `backend/src/services/storage.js` | Configure `IPFS_PROVIDER=pinata` (free tier) or another external store before storing real evidence files. |
| **Low** | Preview origin `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` is currently allowed on Render CORS. | Render dashboard `CORS_ORIGINS` | After promoting to production, decide whether to keep only `https://blueledger-nine.vercel.app` in `CORS_ORIGINS` (or keep preview only while testing). |
| **Info** | `JWT_SECRET` in `sessionStorage` is accessible to same-origin XSS. | `frontend/js/api.js:2-4` | Mitigated today by strict `script-src 'self'`, zero inline handlers/styles (`check-frontend.js`), and DOM escaping. |
| **Info** | Authenticated RBAC, IDOR checks, rate-limiting behavior, and evidence upload scanning (`MALWARE_SCAN=required`) were not exercised live against Render. | Live environment | Verify once an authorized test account is provisioned on Render (and run the 23 skipped DB suites locally with Docker). |

# BlueLedger Integration Test Report

**Test Run Date (UTC):** `2026-12-26T07:48Z`–`07:49Z` (plus headless Chrome browser run at `2026-12-26T06:48Z`)  
**Worktree:** `E:\Projects\blueledger-render-connect` (`feat/connect-render-backend`, base `e0cc2cf` + minimal uncommitted fixes)  
**Node.js:** `v22.18.0`

---

## 1. Automated Verification Summary

| Area | Command / Check | Result | Evidence |
|---|---|---|---|
| Frontend static build, imports, CSP, WCAG AA | `node scripts/check-frontend.js` | **PASS** | `27 files, 21 modules parsed, imports and assets resolved, no external origins or inline styles, contrast audit passed for 23 colour pairs.` |
| DB-free backend unit/integration tests | `node --test backend/tests/{carbon,geo,proxy,storage}.test.js` (with `NODE_PATH` pointing to existing read-only `backend/node_modules`) | **PASS (31/31)** | `pass 31, fail 0, skipped 0, duration_ms 11653.4435` |
| `config.js` runtime API base routing | Node `vm` check across 6 hostnames | **PASS (6/6)** | Hosted Vercel origins → `https://blueledger-backend-ihtb.onrender.com`; `localhost`, `127.0.0.1`, `::1`, `[::1]` → `undefined` (same-origin `/api`) |
| `sw.js` cache & bypass rules | Node `vm` check across 8 fetch cases | **PASS (8/8)** | `bcmrv-shell-v5`; skips `/api/`, `/health`, `/metrics`, `POST`, cross-origin, non-`ok`, and `opaque`; caches `200 basic` shell assets |
| `vercel.json` & `frontend/vercel.json` | JSON parse + header & CSP assertions | **PASS** | 7 security headers present, exact `connect-src 'self' https://blueledger-backend-ihtb.onrender.com`, zero `k4rg` references |
| `render.yaml` Blueprint checks | Text/regex assertions | **PASS** | `plan: free`, `region: singapore`, `healthCheckPath: /health`, `autoDeploy: false`, `CORS_ORIGINS=https://blueledger-nine.vercel.app`, `DATABASE_URL` `sync: false`, zero stale `sigma`/`oregon` |
| `api.js` `blobUrl()` fix check | Source assertions | **PASS** | Conditional `authorization` header (no `Bearer null`), `requestId` propagated |
| Secret scan (`git diff e0cc2cf` & `05fdf6b`) | Regex scan for DB URLs, JWT secrets, keys, Bearer tokens | **PASS (CLEAN)** | `SECRET_SCAN_e0cc2cf: CLEAN`, `SECRET_SCAN_05fdf6b: CLEAN` |
| Live Render health, config, registry, chain | `fetch()` probes (`2026-12-26T07:49:41Z`) | **PASS** | `/health` `200`, `/api/config` `200`, `/api/public/registry` `200`, `/api/chain/status` `200` (`NOT_CONNECTED`) |
| Live CORS preflight matrix | `OPTIONS /api/config` across 3 origins | **PASS (3/3)** | Prod & preview allowed exactly; `https://example.com` denied (`ACAO` omitted) |
| Live bad-credentials login | `POST /api/auth/login` w/ `Origin: https://blueledger-nine.vercel.app` | **PASS** | `401 {"error":"Invalid email or password","requestId":"..."}` + exact `ACAO` |
| Live protected route enforcement | 20 unauthenticated GET probes | **PASS (20/20)** | All returned `401` |
| Headless Chrome on Vercel preview (`06:48Z`) | `chrome.exe --headless=new` (CDP) on `blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` | **PASS** | `window.__API_BASE__` set correctly, script order `["js/config.js","js/app.js"]`, `#/verify` loaded live data (`200`), `0` CORS errors, `0` unintended CSP violations (`example.com` actively blocked), `0` mixed content, `0` JS exceptions |
| **DB/Hardhat backend suites (23 files)** | `audit`, `disputes`, `first-admin`, `geospatial`, `ipfs`, `journey`, `ledger-integrity`, `methodology`, `platform`, `provenance`, `publicevidence`, `recovery`, `registry`, `reports`, `resilience`, `security`, `security2`, `seed`, `startup`, `txrecovery`, `ui`, `validation`, `workflow` | **SKIPPED / BLOCKED** | Local Docker Desktop daemon not running (`npipe:////./pipe/dockerDesktopLinuxEngine` unavailable). |

---

## 2. Verification Matrix (Prompt Section 8)

| Area | Status | Notes |
|---|---|---|
| Backend startup | **PASS (live)** / **BLOCKED (local)** | Live Render `/health` `200`; local `startup.test.js` blocked (no local DB/Docker). |
| Database connectivity | **PASS** | `/health` reports `"database":"connected"` via `SELECT 1`. |
| Backend health/readiness | **PASS** | `200 ok` (`640 ms` warm, `15.844s` cold observed earlier). |
| Vercel-to-Render API connection | **PASS (preview)** / **PENDING (prod)** | Preview verified in headless Chrome; production (`blueledger-nine.vercel.app`) not yet promoted. |
| CORS/preflight | **PASS** | Both Vercel origins allowed exactly; `https://example.com` denied. |
| Authentication | **PARTIAL** | Unauthenticated `401` (20/20) and bad-creds login `401` verified; valid login/logout/session flow pending test account. |
| Database-backed operations | **PARTIAL** | Empty registry & transaction reads verified (`200`); authenticated writes/reads not yet tested on live DB. |
| Frontend feature workflows | **PARTIAL** | Public `#/verify` verified in Chrome; authenticated workflows pending test account & prod deploy. |
| Service-worker behavior | **PASS (unit)** / **PENDING (prod redeploy)** | `sw.js` `v5` verified via Node `vm` (8/8 cases); live preview/prod still serve `v4` until redeployed. |
| Browser console/network errors | **PASS (preview)** | `0` CORS errors, `0` JS exceptions, `0` unintended CSP violations, `0` mixed content. |
| Security checks | **PASS (with documented notes)** | See `BLUELEDGER_SECURITY_VERIFICATION.md`. |

---

## 3. Notes & Minor Findings

- `git diff --check` passed on all modified code/config files; 4 markdown trailing double-spaces were flagged in the pre-existing uncommitted `docs/VERCEL_RENDER_INTEGRATION_REPORT.md`.
- Note on earlier probe: an initial PowerShell `curl.exe` bad-credentials probe stripped JSON quotes and returned `400 Malformed JSON body`. Re-run via Node `fetch()` confirmed the real `401 Invalid email or password` behavior cleanly.
- To run the 23 skipped DB/Hardhat suites locally: start Docker Desktop (or provide an isolated Postgres `TEST_DB_NAME`) and execute `node backend/tests/run.js`.

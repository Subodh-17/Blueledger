# BlueLedger: Test Evidence (2026-12-14)

**Environment:**
- Windows 11, Node 22.
- Throwaway PostgreSQL container `bcmrv-test-pg` (PostGIS 16-3.4, bound to `127.0.0.1:55432`).
- Database `blue_carbon_mrv_test`, created empty from `template0` and marked disposable by `database/mark-test-db.js`.
- A Hardhat node started by `tests/run.js`.
- No production or shared database was touched. Raw logs are in `docs/evidence/upgrade_baseline/` and `docs/evidence/upgrade_fixes/`.

## 1. Baseline (before any change)

| Command | Exit | Result | Wall time |
|---|---|---|---|
| `node scripts/check-frontend.js` | 0 | 28 files, 19 modules, contrast check passed on 23 colour pairs | 1 s |
| `node --test backend/tests/db-guard.test.js` | 0 | 5 pass / 0 fail / 0 skipped | 0.2 s |
| `npm --prefix blockchain test` | 0 | 50 passing | 25 s |
| `npm --prefix backend test` | 0 | 204 tests: 204 pass / 0 fail / 0 cancelled / 0 skipped | 294 s |

## 2. Regression tests: red before the fix, green after

Command: `node tests/run.js tests/proxy.test.js tests/recovery.test.js tests/ui.test.js`

| Run | Exit | Tests | Pass | Fail | Wall time |
|---|---|---|---|---|---|
| Before the fixes (`red_before_fix.log`) | 1 | 39 | 35 | **4**: the 4 new tests, each failing for the defect it targets | 209 s |
| After the fixes (`green_after_fix.log`) | 0 | 39 | 39 | 0 | 236 s |

**Why each new test failed on the old code:**
- `proxy.test.js` #1 and #2: `trustProxy` didn't exist, and the old setting could only be "none" or "trust all".
- `recovery.test.js` "completed key reused for a different request": got `201` instead of `409`. The body reported `amount: 2` RETIRED while the balance moved by 1.
- `ui.test.js` "holder transfers through the form": the `Idempotency-Key` sent was `''`. The API answers that with `400`.

## 3. Full re-run after the fixes

| Command | Exit | Result | Wall time |
|---|---|---|---|
| `node scripts/check-frontend.js` | 0 | passed (as baseline) | 1 s |
| `npm --prefix blockchain test` | 0 | 50 passing | 4 s |
| `npm --prefix backend test` | 0 | 208 tests: 208 pass / 0 fail / 0 cancelled / 0 skipped. 208 = the 204 baseline tests plus the 4 new ones; no existing assertion was changed. | 280 s |
| `node tests/run.js tests/bench/concurrency.bench.js` | 0 | 2 pass / 0 fail | 24 s |

## 4. Concurrency measurement (local; after the fixes; not a before/after optimisation claim)

**Setup:**
- 25 sequential requests per client, against an Express server in the same process.
- A pool of 10 connections.
- A dataset of 1 project and 21 records.
- Latency in milliseconds; `errors` = non-200 responses; `pool wait` = the most requests seen queued for a connection.

| Endpoint | Clients | p50 | p95 | max | req/s | errors | pool wait |
|---|---|---|---|---|---|---|---|
| GET /api/projects | 1 / 2 / 4 / 8 | 5.5 / 6.3 / 11.3 / 19.0 | 5.8 / 8.4 / 16.8 / 27.2 | 6.4 / 22.2 / 29.1 / 51.6 | 183 / 286 / 326 / 399 | 0 | 0 |
| GET /api/records | 1 / 2 / 4 / 8 | 5.9 / 6.8 / 11.4 / 21.0 | 7.7 / 8.7 / 14.5 / 25.8 | 8.0 / 10.0 / 15.8 / 29.5 | 166 / 287 / 341 / 373 | 0 | 0 |
| GET /api/credits | 1 / 2 / 4 / 8 | 5.8 / 6.0 / 8.5 / 15.7 | 7.1 / 8.0 / 11.1 / 19.6 | 7.8 / 8.8 / 12.5 / 20.6 | 166 / 324 / 452 / 494 | 0 | 0 |
| GET /api/overview (admin) | 1 / 2 / 4 / 8 | 80.4 / 79.1 / 97.0 / 181.6 | 106.5 / 109.7 / 112.4 / 267.2 | 107.5 / 110.7 / 144.7 / 289.7 | 12 / 23 / 39 / 45 | 0 | 0 |
| GET /api/public/registry | 1 / 2 / 4 / 8 | 8.6 / 11.4 / 16.3 / 32.2 | 10.7 / 14.3 / 21.5 / 47.3 | 11.9 / 15.3 / 28.9 / 50.4 | 120 / 172 / 234 / 235 | 0 | 0 |

**Reading:**
- No errors at any concurrency, and no pool queuing.
- Throughput levels off at 4-8 clients for the overview and the public registry, which suggests a single-process CPU or query limit rather than a pool limit.
- `/api/overview` is about 15× slower than the other endpoints and is the only profiling candidate. It wasn't optimised: no bottleneck was diagnosed, and the brief forbids unmeasured claims.

**Double spend under contention:**
- 8 simultaneous transfers of 295 credits each, against a balance of 886.
- Result: **3 succeeded** (`201`) and 5 were refused (`409`). The balance went from 886 to exactly 1.
- `consistency.check()` reported the registry and the chain as **consistent**. Wall time was 419 ms.

## 5. Not covered here

- Responsive and accessibility checks across the brief's six viewports. The existing jsdom axe-style checks still pass; no real-browser screenshots were taken.
- The Playwright e2e suite.
- The Android suites (unchanged in this pass).
- Hosted CI.
- Any staging or production verification: the deployments are inactive.

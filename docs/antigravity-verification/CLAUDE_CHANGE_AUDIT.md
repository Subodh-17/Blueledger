# Claude Change Audit (`7a4f1cb..211b654`)

Every commit between pre-Claude base `7a4f1cb` and `211b654` was inspected file by file.

---

## Commits Inspected

| Commit | Author/Scope | Files | Summary |
|---|---|---:|---|
| `bd4bd79` | Vercel Hobby config | 3 | Adds `api/index.js` serverless wrapper (`require("../backend/src/app")`), hoists backend runtime `dependencies` + `overrides` to root `package.json`, updates `vercel.json` to rewrite `/api/:path*`, `/health`, `/metrics` to `/api/index`. |
| `894c9e3` | Android, registry, security, UI, docs | 50 | Room `MIGRATION_2_3` compatibility with published `locationAccuracyM`; `geo.polygonHectares` + 10% project area check; `013_dispute_resolution.sql` + `/disputes/:id/resolve`; `ci.yml` secret-scan fix; `docker-compose.yml` required `JWT_SECRET`; `backend/src/index.js` fail-fast on migration error; `database/create-admin.js`; mobile CSS overflow fix + E2E check fix; removed banned-word check in `scripts/check-frontend.js`; archived old reports to `docs/history/`. |
| `9a7e213` | Hosting docs | 2 | Updated live Vercel URL to `blueledger-nine.vercel.app` and noted no DB is connected. |
| `211b654` | Quality reports | 7 | Added the 7 markdown reports in `docs/engineering-quality/`. |

---

## File-by-File Classification

| Path | Commit | Classification | Notes |
|---|---|---|---|
| `api/index.js` | `bd4bd79` | **Valid / Safe** | Exports Express factory without calling `app.listen()`. Does not run boot migrations (intentional for serverless). |
| `vercel.json` | `bd4bd79` | **Valid / Safe** | `includeFiles: "{backend/src/**,database/migrations/**}"`. `/metrics` is properly auth-gated in `app.js:34-38` (`METRICS_TOKEN` via `timingSafeEqual` or `NCCR_ADMIN`). |
| `package.json` | `bd4bd79`, `894c9e3` | **Valid / Safe** | Dependencies hoisted for Vercel runtime; adds `"admin:create"`. |
| `.github/workflows/ci.yml` | `894c9e3` | **Valid Fix** | Replaces ineffective `! grep` with `if grep -rlE ...; then ... exit 1; fi`. Confirmed 0 matches on tracked files. |
| `docker-compose.yml` | `894c9e3` | **Valid Fix** | `${JWT_SECRET:?...}` removes published 32+-char default signing secret. |
| `backend/src/index.js` | `894c9e3` | **Valid Fix** | Calls `process.exit(1)` if startup migration fails instead of serving a half-migrated schema. |
| `android/.../data/db/AppDatabase.kt` | `894c9e3` | **Valid High-Impact Fix** | Verified directly against `origin/main:AppDatabase.kt` and `origin/main:Entities.kt`, plus `2.json` and `3.json`. See deep dive below. |
| `android/.../RoomMigrationTest.kt` | `894c9e3` | **Valid Test** | Explicitly seeds published v2 layout with `locationAccuracyM`, migrates to v3, verifies `accuracyMeters`, `activityType`, `latitude`, `notes`, `clientRef`, and linked `local_evidence_queue` row preserved. |
| `android/.../CameraAndEvidenceInstrumentedTest.kt` | `894c9e3` | **Valid Test Fix** | Waits for `hasText("Capture Geotagged Photo") and isEnabled()`. |
| `backend/src/services/geo.js` | `894c9e3` | **Partial Fix (Edge-Case Bug)** | Spherical shoelace formula `polygonHectares()` is accurate (~0.5%) for local plots, **but lacked antimeridian longitude wrap (`dlon > 180` / `< -180`)**. Fixed on `audit/antigravity-excellence`. |
| `backend/src/services/projects.js` | `894c9e3` | **Partial Fix (Bypass Bug)** | Checked `geo.validate(...).errors[0]` only, ignoring `SELF_INTERSECTION_NOT_CHECKED` warning for rings > 1,500 vertices (spiral area-inflation bypass!) and did not guard `mapped <= 0` when holes exceed outer ring. Fixed on `audit/antigravity-excellence`. |
| `backend/src/services/disputes.js` | `894c9e3` | **Partial Fix (Stale Response)** | `resolve()` enforces `UPHELD` + confirmed `credit_cancellations` row + `notRaiser: true`, and `CREDIT_FREEZE.submit` rechecks active count. **Bug:** forgot to reload `latest` dispute row after `syncFreeze()`. Also missed pre-existing bug in `withdraw()` hardcoding `onchainFrozen: false`. Both fixed on `audit/antigravity-excellence`. |
| `backend/src/routes/index.js` | `894c9e3` | **Valid Fix** | Adds `POST /disputes/:id/resolve` guarded by `...auth, requireRole(ADMIN)`. |
| `database/migrations/013_dispute_resolution.sql` | `894c9e3` | **Valid Fix** | Atomic `BEGIN..COMMIT`; extends status/event CHECK constraints; updates `credit_disputes_guard()` trigger to allow `UPHELD -> RESOLVED` **only when** `EXISTS (SELECT 1 FROM credit_cancellations WHERE dispute_id = OLD.id)`. |
| `database/create-admin.js` | `894c9e3` | **Valid Feature** | Uses `LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE` to eliminate concurrent double-admin race; checks `password.check()`; records audit log. Tested by `first-admin.test.js`. |
| `backend/tests/disputes.test.js` | `894c9e3` | **Valid Test** | Verifies auth, validation, DB trigger guard without cancellation, partial cancel + resolve + unfreeze + subsequent transfer, and single-use `409` replay. |
| `backend/tests/first-admin.test.js` | `894c9e3` | **Valid Test** | Verifies concurrent `Promise.allSettled` creates exactly 1 admin and that admin can log in. |
| `backend/tests/validation.test.js` | `894c9e3` | **Valid Test** | Tests oversized area, partial area, holes, bowtie, malformed coordinates. |
| `frontend/js/pages/disputes.js` | `894c9e3` | **Valid UI** | Adds `Resolve` action for non-raiser admins on `UPHELD` disputes (requires 10+ char reason). |
| `frontend/js/util.js`, `app.js`, `css/app.css` | `894c9e3` | **Valid UI** | `RESOLVED` label, mobile layout overflow fix, honest prototype note. |
| `e2e/browser.spec.js`, `e2e/run.js` | `894c9e3` | **Valid Test** | Fixes tautological mobile overflow assertion (`sw <= 391` instead of `sw <= window.innerWidth + 1`); adds uphold→cancel→resolve E2E flow; Windows `shell: isWin` fix for `npm root -g`. |
| `scripts/check-frontend.js` | `894c9e3` | **Valid Cleanup** | Removes prohibited-wording censorship (`demo`, `prototype`, etc.) while keeping syntax, import, CSP, manifest, and WCAG contrast checks. |
| `docs/history/*` (20 moved files + `README.md`) | `894c9e3` | **Valid Hygiene** | Pure archive move separating historical reports from active docs. |
| `README.md`, `CHANGELOG.md`, `docs/API.md`, `docs/OPERATIONS.md`, `docs/SECURITY.md`, `docs/SIH25038_ANDROID_INTEGRATION_GUIDE.md`, `docs/ZERO_DOLLAR_HOSTING_ARCHITECTURE.md` | `894c9e3`, `9a7e213` | **Mostly Valid (Minor Staleness)** | `ZERO_DOLLAR_HOSTING_ARCHITECTURE.md` still describes Render backend rewrites despite `bd4bd79` switching Vercel to same-origin `/api/index`. |
| `docs/engineering-quality/*.md` (7 files) | `211b654` | **Mostly Valid (Minor Imprecision)** | Accurate test counts, honest open risks; `SECURITY_REVIEW.md` says "encrypted" without noting `EVIDENCE_ENCRYPTION` defaults to `off`. |

---

## Deep Dive on the Three Critical Changes in `894c9e3`

### 1. Android Room Migration (`AppDatabase.kt`)
- **Verified against published `origin/main`:** `origin/main:android/app/src/main/java/org/bluecarbon/mrv/data/db/AppDatabase.kt` genuinely shipped `version = 2` with `locationAccuracyM`. `origin/main:Entities.kt` used the same column names (`localId`, `remoteId`, `projectId`, `projectCode`, `activityType`, `activityDate`, `latitude`, `longitude`, `locationAccuracyM`, `areaHa`, `ecosystemType`, `methodologyVersion`, `measurementsJson`, `notes`, `syncStatus`, `createdAt`, `updatedAt`) in a different order.
- **Safety:** `renameAccuracyColumn()` uses explicit column lists in `INSERT INTO ... SELECT ...`, avoids `RENAME COLUMN` (requires SQLite 3.25 / Android 11+), recreates the exact `PRIMARY KEY`, `FOREIGN KEY` (`ON DELETE CASCADE`), and `index_local_records_projectId` matching `3.json`. No `fallbackToDestructiveMigration()` exists anywhere in `AppDatabase.kt`.
- **FK safety during migration:** Room enables `PRAGMA foreign_keys = ON` in `onOpen()` (after `onUpgrade()` finishes), so `DROP TABLE local_records` inside `migrate(db)` does not cascade-delete `local_evidence_queue` rows.
- **Quarantine safety:** Pre-v3 rows get `ownerUserId = ''`; `Daos.kt` enforces `ownerUserId != ''` on all owner-scoped reads/updates/syncs, preventing cross-account leakage.

### 2. Credits Tied to Mapped Area (`geo.js`, `projects.js`)
- **Units & math:** `polygonHectares()` computes spherical excess via `R = 6371008.8 m` and divides by `10000` (m² → ha). Outer ring minus holes. Accurate to ~0.5% for coastal plots.
- **Tolerance:** `areaHectares > mapped * 1.1` (10% tolerance for drawing/survey error). Individual monitoring records are separately bounded by `area_ha <= project.area_hectares * 1.05` (`records.js:204` and `carbon.js:53`).
- **Period double-counting:** `credits.js:24` chains each new assessment's `period_start` to the prior non-rejected assessment's `period_end`, preventing overlapping time periods across multiple records.
- **Defects found:**
  1. Rings > 1,500 vertices skipped `selfIntersects()` with only a warning (`SELF_INTERSECTION_NOT_CHECKED`), bypassing the area cap via a spiral ring. **Fixed.**
  2. Antimeridian crossing produced wrapped `dlon` (~359.99°). **Fixed.**
  3. Holes exceeding outer ring produced negative `mapped` instead of a clean geometry error. **Fixed.**
  4. Legacy/null `geometry` projects remain allowed (backward compat; noted as intentional). `MultiPolygon` is rejected at project creation.

### 3. Closing Upheld Disputes (`disputes.js`, `013_dispute_resolution.sql`)
- **Authorization:** Route has `requireRole(ADMIN)`, `transition()` checks `requireAdmin: true` and `notRaiser: true` (the admin who raised the dispute cannot resolve it).
- **Precondition & DB trigger:** Both `disputes.resolve()` and Postgres trigger `credit_disputes_guard()` require `OLD.status = 'UPHELD'` and `EXISTS (SELECT 1 FROM credit_cancellations WHERE dispute_id = OLD.id)`. Crucially, `chainHandlers.js:315` inserts into `credit_cancellations` **only inside `CREDIT_CANCEL.finalize()`** after on-chain confirmation at `CHAIN_CONFIRMATIONS` depth.
- **Unfreeze race guard:** `chainHandlers.js:240` (`CREDIT_FREEZE.submit`) re-counts active disputes (`OPEN`, `UNDER_REVIEW`, `UPHELD`) before calling `chain.setBatchFrozen()` and throws permanent error if a new dispute was raised concurrently.
- **Idempotency:** Single-use state transition `UPHELD -> RESOLVED`; replay returns `409`.
- **Audit trail:** Logs `CREDIT_DISPUTE_RESOLVED` to `credit_dispute_events` (append-only) and `audit_logs` (hash-chained) in one transaction.
- **Defect found:** `resolve()` did not reload `credit_disputes` after `syncFreeze()`, returning stale `onchain_frozen`. **Fixed.** (And pre-existing `withdraw()` bug fixed too.)

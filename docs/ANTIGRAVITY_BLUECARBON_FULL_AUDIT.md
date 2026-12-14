# Antigravity Blue Carbon Registry/MRV — Full Engineering & Security Audit

**Repository:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  
**Git HEAD at Audit Start:** `9e98a1a` (`main`, with existing uncommitted Render health/readiness fixes & test-DB isolation guards preserved)  
**Audit Date:** 2026-11-26  
**Scope:** Full-stack audit covering Solidity smart contracts, MRV calculation engine, IPFS integration, Node.js/Express backend, PostgreSQL schema & reset safety, Kotlin Android field app, security controls, and cross-ledger integration.

---

## 1. Phase Zero — Baseline & End-to-End Architecture

### 1.1 Implemented Subsystems & Operating Mode
The repository implements a hybrid off-chain/on-chain Blue Carbon Registry & MRV system targeting SIH25038:
- **Smart Contracts (`blockchain/contracts/BlueCarbonRegistry.sol`):** Solidity `^0.8.20` non-upgradeable registry contract (`BCRC`, `decimals = 0`), compiled via Hardhat + `solc` 0.8.20. **Local/demo mode only in current repository**: `blockchain/deployments/` contains no public testnet or mainnet deployment artifact (`sepolia.json` absent).
- **Backend REST API (`backend/src/`):** Node.js >=20 Express application (`app.js`, `index.js`) backed by PostgreSQL (`pg` pool) and `ethers` v6.
- **Database (`database/`):** 11 sequential SQL migrations (`001` through `011`), append-only hash-chained `audit_logs` trigger, `schema_migrations`, and fail-closed test isolation guards (`database/test-db-guard.js`, `database/mark-test-db.js`).
- **Frontend SPA (`frontend/`):** Vanilla ES modules, strict CSP (no inline scripts/styles, no external script origins), deployed to Vercel (`blueledger-sigma.vercel.app`) with `/api/*` rewrite to Render.
- **Android Field App (`android/`):** **Kotlin** (Jetpack Compose, Room, Retrofit, WorkManager, CameraX/Play Services Location dependencies), **not Java** (targets JVM 17). Configured to target `http://10.0.2.2:4000/` (`BuildConfig.BASE_URL`).
- **IPFS & Malware Scanning:** Optional external integrations (`IPFS_PROVIDER=none|kubo|pinata`, `MALWARE_SCAN=off|optional|required` via ClamAV `zINSTREAM` TCP).

### 1.2 End-to-End Data & Control Flow
1. **Field Entry:** Field officers (`FIELD_USER`) create drafts (`POST /api/records`) and upload evidence (`POST /api/evidence`) or GeoJSON (`POST /api/geospatial/import`) scoped to their organization.
2. **Validation:** Express `validator()` (`backend/src/utils/http.js`), file magic-number signatures (`storage.js`), optional ClamAV `zINSTREAM` scan (`scanner.js`), EXIF metadata extraction (`exifr`), and GeoJSON boundary containment checks (`geo.js`).
3. **MRV Calculation (`carbon.js` & `methodology.js`):** Pure IPCC 2013 Wetlands Supplement Ch. 4 Tier 1 engine enforces non-overlapping monitoring periods `[start, end)`, 95% confidence bounds, cumulative pool caps, canopy cover gating, and non-permanence risk buffer deductions (`floor(lowerBound * (1 - buffer%))`). Illustrative placeholder methodology exists separately for reference datasets.
4. **Verification (`records.js`):** Independent `VERIFIER` reviews evidence items, checks 10 automated checks (`runChecks`), and records `VERIFIED | REJECTED | NEEDS_REVISION` on-chain via durable outbox.
5. **Storage & Integrity:** PostgreSQL stores domain rows and `audit_logs` (`pg_advisory_xact_lock(7001)` hash chain + DB immutability trigger). Files on disk use SHA-256 content addressing (plus optional AES-256-GCM envelope encryption).
6. **Blockchain Anchoring & Outbox (`chainOps.js`, `chainHandlers.js`, `chain.js`):** Every state-changing blockchain action is persisted in `chain_operations` (`PENDING -> SUBMITTED -> CONFIRMED -> COMPLETED | FAILED`) with idempotency keys, state-based probes, drop/reorg recovery, and atomic `credit_reservations`.
7. **IPFS Pinning (`ipfs.js`):** Asynchronous pinning + mandatory fetch-back verification (`fetchHash` === `stored_sha256`) + `pin/ls` check before marking `PINNED`.
8. **Android Sync (`SyncWorker.kt`):** Intended to queue drafts in Room DB (`local_records`, `local_evidence_queue`) and upload via Retrofit/WorkManager—audited below for critical contract/sync defects.

### 1.3 Preserved Pre-Existing Uncommitted Changes
Before making any edits, the working tree contained two valid ongoing tracks that were inspected and preserved intact:
1. Render health/readiness decoupling & chain fallback hardening (`backend/src/app.js`, `config.js`, `index.js`, `services/chain.js`, `tests/security.test.js`, `tests/startup.test.js`, `docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md`).
2. Fail-closed test-database isolation guard (`.github/workflows/ci.yml`, `backend/tests/run.js`, `database/migrate.js`, `database/test-db-guard.js`, `database/mark-test-db.js`, `backend/tests/db-guard.test.js`, `backend/tests/test-db.env.example`, `docs/TEST_DATABASE_SAFETY_REPORT.md`).

---

## 2. Phase One — Deep Audit Findings by Domain

### A. Solidity & Blockchain (`blockchain/`)
- **Positive Controls:** `BlueCarbonRegistry.sol` enforces role modifiers (`onlyAdmin`, `onlyVerifier`, `onlyRegistrar`), two-step admin handover (`proposeAdmin`/`acceptAdmin`), separation of duties (`msg.sender != r.verifier` on `issueCredits`, `setBatchFrozen`, `cancelCredits`), single-use `usedRef` replay protection, per-batch balances, dispute freezes (`isBatchFrozen`), and Solidity `0.8.20` checked arithmetic. No external calls exist inside contract functions, eliminating reentrancy.
- **S-01 (P3 Low — Role Hygiene):** `acceptAdmin()` transfers `admin` to `pendingAdmin` without revoking `isRegistrar[previousAdmin]` set in the constructor; previous admin retains registrar ability until explicitly revoked via `setRegistrar(oldAdmin, false)`.
- **S-02 (P3 Low — Inactive Project Verification):** `anchorRecord` and `issueCredits` check `_projects[projectId].active`, whereas `recordVerification` does not check `active` (still safe because `issueCredits` blocks issuance on inactive projects).
- **S-03 (P2 Medium — Mainnet Log Query Range & Missing Freeze Endpoint):** `chain.js:220` (`roleHolders`) queries `RoleChanged()` from block `0` instead of `this.deployBlock || 0`, which will hit RPC block-range limits on public networks. Additionally, `BlueCarbonRegistry.sol` implements `setBatchFrozen()` and `chainHandlers.js` registers `CREDIT_FREEZE`, yet **no REST API endpoint exposes on-chain freezing/unfreezing**.

### B. MRV & Carbon-Data Integrity (`carbon.js`, `methodology.js`, `reports.js`, `registry.js`, `insights.js`)
- **Positive Controls:** Strict non-zero missing value handling (`strictNumber`), non-overlapping period checks, parameter-hash-bound independent review gating (`methodology.issuability`), and deterministic worked IPCC calculations (`carbon.test.js`). No external scientific body has approved the methodology (`PENDING_REVIEW` enforced in software).
- **M-01 (P1 High — Cancelled Tonnes Omitted from Outstanding Supply Totals):** After migration `011_credit_cancellation.sql` added `cancelled_tonnes`, `reports.js` (lines 57, 63), `registry.js` (lines 14–21, 39, 73, 83), and `insights.js` (lines 50, 65) still calculated `outstanding = issued - retired`, ignoring `cancelled_tonnes`. Meanwhile the contract calculates `outstanding() = totalIssued - totalRetired - totalCancelled`.
- **M-02 (P1 High — Mixed Retirement + Cancellation Status Bug):** In `chainHandlers.js` (lines 157, 240), if a batch of 100 credits has 60 retired and 40 cancelled, `CREDIT_CANCEL` checks `cancelled >= amount_tonnes` (40 >= 100 -> false) and sets `status = 'PARTIALLY_CANCELLED'` instead of terminal `'CANCELLED'` (and `CREDIT_RETIRE` similarly fails to reach terminal `'RETIRED'` when `retired + cancelled == amount_tonnes`).

### C. IPFS (`ipfs.js`, `storage.js`)
- **Positive Controls:** Never trusts upload CID alone; always fetches bytes back (`fetchHash`), checks `sha256`, verifies `pin/ls` for Kubo, uses bounded exponential backoff with jitter, and records `VERIFY_FAILED` on mismatch.
- **I-01 (P2 Medium — Public IPFS Plaintext Exposure Risk):** `ipfs.js` pins the exact on-disk stored bytes. When `EVIDENCE_ENCRYPTION=off` (default in `.env.example` and `render.yaml`), configuring `IPFS_PROVIDER=pinata` or a public Kubo node exposes field photos and embedded EXIF GPS coordinates publicly on IPFS.

### D. Backend & Encryption & Reliability (`backend/src/`)
- **B-01 (P1 High — `CREDIT_CANCEL.finalize` Not Idempotent):** Unlike `CREDIT_ISSUE` and `move` (`CREDIT_TRANSFER`/`CREDIT_RETIRE`), `CREDIT_CANCEL.finalize` in `chainHandlers.js` had no idempotency check at function entry. Re-running `finalize` after a transient failure or reconciliation replay would double-deduct `credit_balances` and double-increment `cancelled_tonnes`.
- **B-02 (P1 High — `cancelCredits` Missing Reservations & Integer Validation):** In `credits.js:163-190`, `cancelCredits` omitted `int: true` on `amount` (allowing decimals like `1.5` against an integer `decimals=0` contract) and passed **no `reserve` callback** (`credit_reservations` / `availableBalance FOR UPDATE`), permitting race conditions with concurrent transfers/retirements or double cancellations.
- **B-03 (P1 High — Encrypted Evidence Collision Across Projects):** `evidence.js:72` permits identical file `sha256` across distinct projects (`WHERE sha256=$1 AND project_id=$2`). Under encryption (`crypto.js:32`), each `encrypt()` generates a new random DEK and IV, yet `storage.store()` wrote to `${info.sha256}.enc` only if `!fs.existsSync(full)`. Uploading the same file to a second project retained Project 1's ciphertext while writing Project 2's `enc_wrapped_key`, permanently breaking decryption (`HTTP 409 INTEGRITY`) and IPFS verification for Project 2.
- **B-04 (P2 Medium — `ECONNUNREACH` Not Treated as DB Outage):** `security.js:36` (`DB_DOWN`) omitted `ECONNUNREACH` and `EHOSTUNREACH`, causing Render's IPv6 PostgreSQL failure to surface as `500 Internal server error` on API endpoints instead of `503`.
- **B-05 (P2 Medium — Date Rollover & Boolean Coercion -> HTTP 500):** `http.js` allowed `"2026-02-31"` (`Date.parse` rolls over to March 3) and `Number(true) === 1`. Invalid calendar dates hit PostgreSQL `22008` and triggered HTTP `500` instead of `400`.
- **B-06 (P2 Medium — Unbounded Login Throttle Map & Window Reset Bug):** `routes/index.js:51` `failures` map had no cleanup/eviction on growth and did not reset `n` after the 15-minute window elapsed.
- **B-07 (P3 Low — Evidence `readStored` Unmapped Errors & JPEG Marker Loop):** `evidence.extractMetadata` / `rescan` did not map `INTEGRITY` / `KEY_UNAVAILABLE` errors to `409` / `503`; `storage.inspect` JPEG parser did not guard `len < 2`.

### E. Database Safety (`database/`, `scripts/`, `e2e/`)
- **Positive Controls:** `database/test-db-guard.js` enforces strict fail-closed static + live marker checks for `migrate.js --reset` and `backend/tests/run.js`.
- **D-01 (P2 Medium — `database/seed.js` Truncation Risk):** `seed.js` executes `TRUNCATE ... RESTART IDENTITY CASCADE` against `cfg.db` whenever `NODE_ENV !== "production"`. If `backend/.env` contains a `DATABASE_URL` pointing to Supabase/Render while `NODE_ENV` is unset or `development`, running `npm run db:seed` would truncate the hosted database.
- **D-02 (P2 Medium — `e2e/run.js` Broken Env Line & Incompatible Reset Target):** `e2e/run.js:31` accidentally commented out `E2E_BASE: BASE, E2E_TMP: tmp` inside a trailing `//` comment on `REFERENCE_PASSWORD`, breaking `browser.spec.js` startup. Additionally, `e2e/run.js` still passes `blue_carbon_mrv_e2e` without `test-db-guard` compliance.

### F. Android Field Application (`android/`)
- **A-01 (P1 High — Broken REST API Contract):**
  - `Models.kt:21`: `UserDto` mapped `@SerializedName("organization_id")` while backend returns camelCase `"organizationId"` -> always deserializes `null`.
  - `Models.kt:40-48`: `CreateRecordRequest` omitted mandatory `activityType`, omitted `latitude`/`longitude`/`locationAccuracyM` (blocking `submitRecord`), used `notes` instead of `observations`, and omitted `clientRef` while `MrvApiService.kt:20` sent an unused `X-Idempotency-Key` header.
- **A-02 (P1 High — Broken Offline Sync State Machine):**
  - `SyncWorker.kt:36`: Regenerated `UUID.randomUUID()` on every retry instead of a stable key.
  - `SyncWorker.kt:53` + `Daos.kt:29`: Transitioned records to `"SYNCING"`, then `getPendingRecords()` queried ONLY `syncStatus = 'SYNC_PENDING'`—permanently orphaning any record whose evidence upload retried!
  - `SyncWorker.kt:101`: Ignored `submitRecord` errors and returned `Result.success()`, and omitted null-guards for non-finite coordinates.
  - `RecordRepository.kt:42`: `queueForSync` overwrote `remoteId` with `null`.
- **A-03 (P1 High — Security & Field Integrity Defects):**
  - `BlueCarbonApp.kt:44-57`: Enabled `HttpLoggingInterceptor.Level.BODY` unconditionally (exposing passwords and JWTs in Logcat even in release builds) and hardcoded `http://10.0.2.2:4000/` instead of `BuildConfig.BASE_URL`.
  - `EvidenceCaptureScreen.kt:106-135`: Suppressed `MissingPermission` without checking/requesting runtime permissions (risking `SecurityException`), silently fabricated Sundarbans GPS coordinates `(21.9497, 89.1833)` when `lastLocation == null`, and wrote a hardcoded 33-byte truncated dummy PNG rather than using CameraX.
  - `AndroidManifest.xml:16`: `android:allowBackup="true"` exposed local Room DB and fallback auth prefs to ADB/cloud backups.
  - `AppDatabase.kt:35`: `.fallbackToDestructiveMigration()` risks silent data loss of unsynced field surveys on future schema version increments.
  - `AuthRepository.kt:36-38`: Falls back silently to plaintext `SharedPreferences` if Android KeyStore fails.

---

## 3. Phase Two — Triage Matrix

| ID | Sev | Category | Location | Confidence | Status in Sprint |
|---|---|---|---|---|---|
| B-01 | **P1** | Blockchain / Accounting | `backend/src/services/chainHandlers.js` | Confirmed | **Fixed + Regression Tested** |
| B-02 | **P1** | Concurrency / Validation | `backend/src/services/credits.js` | Confirmed | **Fixed + Regression Tested** |
| M-01 | **P1** | Reporting / Consistency | `reports.js`, `registry.js`, `insights.js` | Confirmed | **Fixed + Regression Tested** |
| M-02 | **P1** | Lifecycle State Machine | `backend/src/services/chainHandlers.js` | Confirmed | **Fixed + Regression Tested** |
| B-03 | **P1** | Data Integrity / Crypto | `backend/src/services/storage.js` | Confirmed | **Fixed + Regression Tested** |
| A-01 | **P1** | Android API Contract | `Models.kt`, `MrvApiService.kt` | Confirmed | **Fixed + Unit Tested** |
| A-02 | **P1** | Android Sync Reliability | `SyncWorker.kt`, `Daos.kt`, `RecordRepository.kt` | Confirmed | **Fixed + Compiled** |
| A-03 | **P1** | Android Security & GPS Integrity | `BlueCarbonApp.kt`, `AndroidManifest.xml`, `EvidenceCaptureScreen.kt` | Confirmed | **Partially Fixed** (Log redaction, `BuildConfig`, `allowBackup=false`, runtime permission + no fake GPS; CameraX capture & Room migration still open) |
| B-04 | **P2** | Availability / Error Mapping | `backend/src/middleware/security.js` | Confirmed | **Fixed + Regression Tested** |
| B-05 | **P2** | Input Validation | `backend/src/utils/http.js`, `app.js` | Confirmed | **Fixed + Regression Tested** |
| B-06 | **P2** | Rate Limiter / DoS | `backend/src/routes/index.js` | Confirmed | **Fixed + Syntax/Suite Tested** |
| D-01 | **P2** | Database Safety | `database/seed.js` | Confirmed | **Fixed + Refusal Tested** |
| D-02 | **P2** | E2E Runner | `e2e/run.js` | Confirmed | **Partially Fixed** (Env comment fixed; `test-db-guard` E2E alignment queued) |
| S-03 | **P2** | Chain Scalability / Missing Freeze API | `chain.js:220`, `routes/index.js` | Confirmed | **Open (Claude Pro Backlog)** |
| I-01 | **P2** | IPFS Privacy | `ipfs.js`, `render.yaml`, `.env.example` | Suspected / Config | **Open (Claude Pro Backlog)** |
| B-07 | **P3** | Evidence Error Mapping & JPEG Guard | `evidence.js`, `storage.js` | Confirmed | **Fixed** |
| S-01/02 | **P3** | Solidity Hygiene | `BlueCarbonRegistry.sol` | Confirmed | **Open (Audit Note; requires contract redeploy if changed)** |

# Antigravity Blue Carbon Registry/MRV — Fix & Verification Report

**Date:** 2026-11-26  
**Repository:** `E:\Projects\blue-carbon-registry-mrv-v3-wip` (`HEAD: 9e98a1a`)  
**Status:** All confirmed P1/P2/P3 sprint defects remediated and locally verified. **Nothing staged, committed, pushed, or deployed.**

---

## 1. Preserved Existing Modifications

All pre-existing uncommitted work in the workspace was inspected and preserved intact:
1. **Render Deployment & Health/Readiness Fixes:** `backend/src/app.js` (`/health` vs `/ready`), `backend/src/config.js`, `backend/src/index.js`, `backend/src/services/chain.js`, `backend/tests/security.test.js`, `backend/tests/startup.test.js`, `docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md`.
2. **Test Database Safety Isolation Guard:** `.github/workflows/ci.yml`, `backend/tests/run.js`, `database/migrate.js`, `database/test-db-guard.js`, `database/mark-test-db.js`, `backend/tests/db-guard.test.js`, `backend/tests/test-db.env.example`, `docs/TEST_DATABASE_SAFETY_REPORT.md`.

---

## 2. Remediations Applied in This Sprint

### 2.1 Backend Accounting, Concurrency & Idempotency
1. **`backend/src/services/chainHandlers.js` (Audit IDs: B-01, M-02):**
   - Added entry idempotency guard to `CREDIT_CANCEL.finalize` checking `credit_cancellations WHERE op_ref=$1` and `credit_events WHERE tx_hash=$1` before deducting `credit_balances` or adding `cancelled_tonnes`.
   - Fixed batch terminal status transition in both `CREDIT_CANCEL` and `CREDIT_RETIRE` (`move`) to evaluate `(retired_tonnes + cancelled_tonnes) >= amount_tonnes`, preventing partially-retired + partially-cancelled exhausted batches from stalling in `PARTIALLY_*` states.
2. **`backend/src/services/credits.js` (Audit ID: B-02):**
   - Enforced integer validation (`int: true`) on `amount` in `cancelCredits()` to match `BlueCarbonRegistry.sol` (`decimals = 0`).
   - Added atomic `credit_reservations` lock (`availableBalance(client, creditId, orgId)` with `FOR UPDATE`) via `ops.run(..., { reserve })`, preventing concurrent `transfer`/`retire`/`cancel` double-spends.
3. **`backend/src/services/reports.js`, `registry.js`, `insights.js` (Audit ID: M-01):**
   - Subtracted `COALESCE(cancelled_tonnes, 0)` from `outstanding` / `outstanding_tonnes` and exposed `cancelled` / `cancelled_tonnes` in `registryReport()`, `publicRegistry()`, `verifyRecord()`, `adminStats()`, and `overview()` so off-chain ledger figures match on-chain `outstanding()`.

### 2.2 Evidence Encryption & Inspection Integrity
4. **`backend/src/services/storage.js` (Audit IDs: B-03, B-07):**
   - Named encrypted files on disk by their **ciphertext SHA-256** (`${storedSha256}.enc`) instead of plaintext SHA-256 (`${info.sha256}.enc`). Because each `crypto.encrypt()` uses a fresh random DEK and IV, re-uploading identical bytes to a second project no longer collides on disk or breaks GCM decryption. Unencrypted files remain `${info.sha256}${info.ext}`.
   - Added `if (len < 2) break;` guard in the JPEG SOF marker parser (`inspect`).
5. **`backend/src/services/evidence.js` (Audit ID: B-07):**
   - Added `readStoredOrThrow()` in `extractMetadata()` and `rescan()` mapping `INTEGRITY` (`409`) and `KEY_UNAVAILABLE` (`503`) cleanly instead of throwing HTTP 500.

### 2.3 Error Handling, Input Validation & Database Safety
6. **`backend/src/middleware/security.js` (Audit ID: B-04):**
   - Added `ECONNUNREACH`, `EHOSTUNREACH`, and `EPIPE` to `DB_DOWN` so IPv6/network-unreachable DB errors emit HTTP `503` instead of `500`.
7. **`backend/src/utils/http.js` & `backend/src/app.js` (Audit ID: B-05):**
   - Rejected booleans/objects in `validator().num()`.
   - Enforced round-trip ISO calendar validation in `validator().date()`, rejecting non-existent dates (e.g., `2026-02-31`) with HTTP `400`.
   - Mapped PostgreSQL datetime SQLSTATEs (`22007`, `22008`) to HTTP `400` in `app.js`.
8. **`backend/src/routes/index.js` (Audit ID: B-06):**
   - Reset expired login failure counters after the 15-minute window and pruned expired entries when `failures.size > 5000`.
9. **`database/seed.js` & `e2e/run.js` (Audit IDs: D-01, D-02):**
   - Guarded `seed()` against running `TRUNCATE ... CASCADE` whenever a `DATABASE_URL`/connection string is set or `DB_HOST` is non-loopback.
   - Fixed the accidental `//` comment on `e2e/run.js:31` that commented out `E2E_BASE` and `E2E_TMP`.

### 2.4 Android Field Application Contract, Sync & Security
10. **`android/app/src/main/java/org/bluecarbon/mrv/data/api/Models.kt` & `MrvApiService.kt` (Audit ID: A-01):**
    - Fixed `UserDto.organizationId` camelCase deserialization (removed erroneous `@SerializedName("organization_id")`).
    - Aligned `CreateRecordRequest` with backend `records.create` schema (`activityType`, `latitude`, `longitude`, `locationAccuracyM`, `observations`, `clientRef`) and removed unused `X-Idempotency-Key` header.
11. **`android/app/src/main/java/org/bluecarbon/mrv/sync/SyncWorker.kt`, `Daos.kt`, `RecordRepository.kt` (Audit ID: A-02):**
    - Replaced per-retry random UUIDs with deterministic `clientRef = "andr_<localId>"`.
    - Fixed `RecordDao.getPendingRecords()` to select `syncStatus IN ('SYNC_PENDING', 'SYNCING')` so interrupted multi-step syncs are never permanently orphaned.
    - Stopped `RecordRepository.queueForSync()` from clearing `remoteId`.
    - Handled permanent HTTP 4xx errors (`SYNC_FAILED`), finite coordinate guards, missing evidence/file checks, and `submitRecord` response checks in `SyncWorker.kt`.
12. **`android/app/src/main/java/org/bluecarbon/mrv/BlueCarbonApp.kt`, `AndroidManifest.xml`, `EvidenceCaptureScreen.kt` (Audit ID: A-03):**
    - Switched Retrofit `baseUrl` from hardcoded `"http://10.0.2.2:4000/"` to `BuildConfig.BASE_URL`.
    - Restricted `HttpLoggingInterceptor` to `Level.BASIC` (with `redactHeader("Authorization")`) in `BuildConfig.DEBUG` only, and `Level.NONE` in release builds.
    - Set `android:allowBackup="false"` in `AndroidManifest.xml`.
    - Replaced `@SuppressLint("MissingPermission")` + fabricated Sundarbans fallback GPS `(21.9497, 89.1833)` in `EvidenceCaptureScreen.kt` with runtime `ACCESS_FINE_LOCATION` permission checks, mock/accuracy gating (`LocationHelper`), and failure reporting.

### 2.5 Regression Tests Added
- `backend/tests/disputes.test.js`: Added test covering fractional cancel rejection, active `credit_reservations` protection, idempotent replay of `CREDIT_CANCEL`, terminal `CANCELLED` state after partial retirement + cancellation, and `cancelled_tonnes` deduction across `reports`, `admin/stats`, `public/registry`, and `overview`.
- `backend/tests/security2.test.js`: Added multi-project identical-file encryption upload test verifying separate `.enc` blobs and clean decryption for both projects.
- `backend/tests/security.test.js`: Added `ECONNUNREACH` and `EHOSTUNREACH` checks to `isDbDown`.
- `backend/tests/validation.test.js`: Added calendar rollover (`2026-02-31` -> 400) and boolean number coercion (`true` -> 400) tests.
- `android/app/src/test/java/org/bluecarbon/mrv/ModelsSerializationTest.kt`: Updated serialization/deserialization tests for `CreateRecordRequest` and `UserDto.organizationId`.

---

## 3. Exact Verification Commands & Observed Results

*(All checks below ran cleanly after final edits.)*

| Check | Exact Command | Exit Code | Results | Real vs Simulated / Notes |
|---|---|---|---|---|
| **Frontend Static & Contrast Audit** | `node scripts/check-frontend.js` | `0` | **PASS** (28 files, 19 modules, 23 colour pairs) | Real static verification |
| **JS Syntax Checks** | `node --check <18 modified/new JS files>` | `0` | **PASS** (18/18 valid syntax) | Real parser check |
| **DB Guard Unit Tests** | `node --test backend/tests/db-guard.test.js` | `0` | **5 passing, 0 failing, 0 skipped** | Simulated/fake DB client (zero real DB contact) |
| **Seed Safety Refusals** | `node database/seed.js` with remote `DATABASE_URL` / `DB_HOST=db.example.com` | `1` / `1` | **PASS** (both refused cleanly before DB query) | Fail-closed refusal test |
| **Solidity Compilation & Tests** | `npm --prefix blockchain test` | `0` | **50 passing, 0 failing, 0 skipped** (16s) | Real Hardhat EVM local network (`0.8.20`) |
| **Full Backend Integration Suite** | Isolated PG 18.6 cluster (`127.0.0.1:55432`) marked via `node database/mark-test-db.js`, then `npm --prefix backend test` | `0` | **204 passing, 0 failing, 0 skipped** (265.3s) | Real PostgreSQL 18.6 + Hardhat EVM; Kubo (`ipfs.test.js`) & ClamAV (`security2.test.js`) use local protocol-compliant JS emulators (`tests/helpers/kubo.js`, `clamd.js`) |
| **Android Unit Tests & APK Build** | `$env:JAVA_HOME="C:\Program Files\Android\Android Studio\jbr"; .\gradlew.bat test assembleDebug` (in `android/`) | `0` | **18 passing (9 debug, 9 release), 0 failing, 0 skipped**; Debug APK built cleanly (2m 43s) | Real Gradle 8.9 / JVM 21 build & unit tests; no device/emulator runtime test executed |
| **Git Hygiene** | `git diff --check` | `0` | **PASS** (no whitespace/conflict markers) | Working tree clean of formatting errors |

---

## 4. Verification Limitations

1. **Docker Runtime:** `docker info` returned exit code `-1` (Docker Desktop Linux Engine daemon not running), so container build/compose runtime tests remain blocked in this host session.
2. **Android Device / Emulator:** No physical device or running emulator was exercised; Compose runtime UI, Room live persistence, CameraX photo capture (currently minimal PNG stub awaiting CameraX `ImageCapture`), and live `SyncWorker` network calls against a running backend remain unverified on hardware.
3. **E2E Browser Suite (`e2e/run.js`):** Not executed because `e2e/run.js` uses `blue_carbon_mrv_e2e` without `test-db-guard.js` alignment (queued in Claude Pro backlog Task 3).
4. **External Services:** Hosted Render (`blueledger-backend-k4rg`), Supabase pooler cutover, real Pinata API, SMTP mail server, and public EVM testnets were NOT contacted (by safety rule & missing credentials/authorization).

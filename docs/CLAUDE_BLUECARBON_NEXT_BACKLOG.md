# Claude Pro Backlog — Blue Carbon Registry & MRV System

**Prepared by:** Antigravity Audit & Remediation Sprint (2026-11-26)  
**Baseline:** `E:\Projects\blue-carbon-registry-mrv-v3-wip` (HEAD `9e98a1a` + preserved local fixes)

This ranked backlog contains **only verified open gaps and architectural follow-ups** not already resolved in the current workspace. Every item includes concrete evidence, files, dependencies, safeguards, and objective acceptance criteria.

---

## Recommended Sequence

1. **Task 1:** Android Real CameraX Capture, Room `Migration(1, 2)` (`activityType`/GPS), Fail-Closed Prefs & Emulator Verification
2. **Task 2:** On-Chain Batch Freeze Endpoint (`POST /api/credits/:id/freeze`) & Dispute Console Integration
3. **Task 3:** E2E Playwright Runner Alignment with `test-db-guard.js` (`e2e/run.js`)
4. **Task 4:** Public EVM RPC Scalability (`chain.js` `deployBlock` Chunked Log Queries) & Testnet Deployment Readiness
5. **Task 5:** IPFS Encryption Privacy Guard & Concurrent Pinning Claim Lock (`ipfs.js`)
6. **Task 6:** Hosted Render/Supabase Live Cutover Verification (User-Authorized Deploy Gate)
7. **Task 7:** Backend Upload Streaming & `audit.verifyChain()` Cursor Streaming at Scale

---

## Task 1 — Android CameraX Image Capture, Room Migration(1, 2), Fail-Closed Auth Prefs & Emulator Verification

- **Priority:** P1 High
- **Expected Impact:** Eliminates the last hardware/UI gap blocking genuine field evidence capture on Android devices and prevents destructive Room DB wipes on future upgrades.
- **Evidence:**
  - `android/app/src/main/java/org/bluecarbon/mrv/ui/screens/EvidenceCaptureScreen.kt:142-151` writes a valid minimal 1x1 PNG stub (`field_photo_*.png`) rather than launching CameraX `ImageCapture` (despite `androidx.camera:camera-*` dependencies in `android/app/build.gradle:95-99`).
  - `android/app/src/main/java/org/bluecarbon/mrv/data/db/Entities.kt:32-46` `LocalRecord` lacks dedicated `activityType`, `latitude`, `longitude`, and `accuracyMeters` columns; `SyncWorker.kt` currently defaults `activityType = "MONITORING_SURVEY"` and borrows GPS from the first evidence item.
  - `android/app/src/main/java/org/bluecarbon/mrv/data/db/AppDatabase.kt:35` calls `.fallbackToDestructiveMigration()`.
  - `android/app/src/main/java/org/bluecarbon/mrv/data/repository/AuthRepository.kt:36-38` falls back silently to unencrypted `mrv_fallback_auth_prefs`.
- **Problem:** Field users on real devices cannot take actual camera photographs with embedded EXIF metadata, cannot choose `activityType` (`PLANTING`, `MONITORING_SURVEY`, etc.) in `RecordCreateScreen.kt`, risk losing unsynced Room data on future DB upgrades, and store JWTs unencrypted if Android KeyStore fails.
- **Scope:**
  - Wire CameraX `Preview` + `ImageCapture` (or `ActivityResultContracts.TakePicture` via existing `FileProvider` in `AndroidManifest.xml`) + `CAMERA` runtime permission flow.
  - Add `activityType`, `latitude`, `longitude`, `accuracyMeters` to `LocalRecord` + `RecordCreateScreen.kt` selector, bump `AppDatabase` version `1 -> 2` with explicit `Migration(1, 2)` and `exportSchema = true` (removing `.fallbackToDestructiveMigration()`).
  - Replace silent `mrv_fallback_auth_prefs` with explicit KeyStore recovery/re-auth prompt (`fail closed` rather than storing JWTs in plaintext).
  - Add instrumented/Roboelectric/Compose UI tests + SyncWorker unit tests (`MockWebServer`).
- **Why Claude Pro Should Handle It:** Multi-file coordinated Kotlin UI + Room migration + CameraX lifecycle + `MockWebServer` test authoring requires deep Android Jetpack architectural design and device/emulator testing.
- **Files / Modules:**
  - `android/app/src/main/java/org/bluecarbon/mrv/ui/screens/EvidenceCaptureScreen.kt`
  - `android/app/src/main/java/org/bluecarbon/mrv/ui/screens/RecordCreateScreen.kt`
  - `android/app/src/main/java/org/bluecarbon/mrv/data/db/Entities.kt`, `AppDatabase.kt`, `Daos.kt`
  - `android/app/src/main/java/org/bluecarbon/mrv/data/repository/AuthRepository.kt`, `RecordRepository.kt`
  - `android/app/src/main/java/org/bluecarbon/mrv/sync/SyncWorker.kt`
  - `android/app/src/test/java/org/bluecarbon/mrv/`
- **Dependencies:** OpenJDK 21 (`Android Studio\jbr`), Android SDK 34; physical device or Android Emulator for instrumented tests.
- **Acceptance Criteria:**
  1. Real JPEG photo captured via CameraX/TakePicture writes non-trivial bytes (>1KB) with valid JPEG magic bytes (`FF D8 FF`) and SHA-256 computed cleanly.
  2. `AppDatabase` `Migration(1, 2)` tested with Room `MigrationTestHelper` preserving existing draft rows without data loss.
  3. `SyncWorker` unit test with `MockWebServer` verifies `POST /api/records` -> `POST /api/evidence` -> `POST /api/records/{id}/submit` succeeds end-to-end against backend contract, and retries/terminates accurately on 4xx vs 5xx.
  4. `./gradlew.bat test assembleDebug` passes with 0 failures.
- **Risks & Safeguards:** Risk of breaking existing Room DBs if migration SQL mismatches column nullability -> validate via Room schema export JSON and migration unit tests; never retain `.fallbackToDestructiveMigration()`.

---

## Task 2 — Expose On-Chain Batch Freeze API (`POST /api/credits/:id/freeze`) & Governance UI Control

- **Priority:** P1 High
- **Expected Impact:** Completes the on-chain dispute remedy lifecycle (`setBatchFrozen` -> `cancelCredits`) across contract, API, and UI.
- **Evidence:**
  - `blockchain/contracts/BlueCarbonRegistry.sol:269-276` implements `setBatchFrozen(recordId, frozen, caseHash)`.
  - `backend/src/services/chain.js:208-210` implements `setBatchFrozen(...)`.
  - `backend/src/services/chainHandlers.js:185-213` registers durable handler `CREDIT_FREEZE` (updating `carbon_credits.is_frozen` and `credit_disputes.onchain_frozen`).
  - `database/migrations/011_credit_cancellation.sql:3,11-12` created `is_frozen`, `onchain_frozen`, `freeze_tx_hash` columns.
  - `backend/src/routes/index.js` contains **zero** routes calling `CREDIT_FREEZE` (`ops.run("CREDIT_FREEZE", ...)`).
- **Problem:** Administrators cannot invoke contract-level batch freezing through the REST API or UI even though contract, schema, and outbox handler are already built.
- **Scope:**
  - Add `credits.setBatchFrozen(actor, creditId, body)` enforcing `NCCR_ADMIN` role, separation of duties (`actor.id !== verifier_id`), optional `disputeId`, `frozen: boolean`, `reason`, and `ops.run("CREDIT_FREEZE", ...)`.
  - Register `POST /api/credits/:id/freeze` in `backend/src/routes/index.js`.
  - Add Freeze/Unfreeze action UI on `frontend/js/pages/credits.js` / `disputes.js` and update `disputes.js` stale docstring where needed **without** changing `disputes.raise` behavior (which `disputes.test.js:52` asserts must stay off-chain).
- **Why Claude Pro Should Handle It:** Cross-layer feature addition (API route, service separation-of-duties validation, frontend UI control, and JSDOM/API regression tests) needing care not to violate existing `disputes.test.js` assertions.
- **Files / Modules:** `backend/src/routes/index.js`, `backend/src/services/credits.js`, `frontend/js/pages/credits.js`, `frontend/js/pages/disputes.js`, `backend/tests/disputes.test.js`.
- **Dependencies:** Isolated PostgreSQL + Hardhat local node test runner.
- **Acceptance Criteria:**
  1. `POST /api/credits/:id/freeze` (`{ frozen: true, reason, disputeId }`) succeeds for `NCCR_ADMIN`, rejects `FIELD_USER`/`VERIFIER` (403), and rejects the record's own verifier (403).
  2. Subsequent direct on-chain `transfer`/`retire` reverts while frozen and succeeds after `{ frozen: false }`.
  3. Existing `disputes.test.js` test (`a dispute holds transfers... and creates no blockchain operation`) continues to pass unmodified.
- **Risks & Safeguards:** Risk of breaking `disputes.test.js` if `disputes.raise` triggers a chain op -> keep freeze an explicit admin action separate from `disputes.raise`.

---

## Task 3 — Align `e2e/run.js` with `test-db-guard.js` & Execute Real-Browser Playwright Suite

- **Priority:** P2 Medium
- **Expected Impact:** Restores `npm run test:e2e` real-browser verification against isolated databases under the new fail-closed DB guard.
- **Evidence:**
  - `e2e/run.js:22-32,43` still uses `DB_NAME = "blue_carbon_mrv_e2e"` (fails `*_test` regex in `database/test-db-guard.js`), lacks `TEST_DB_ALLOW_RESET`, loads `backend/.env` (`lines 15-20`), and calls `database/migrate.js --reset` (`line 43`) which `test-db-guard.js` now refuses.
- **Problem:** After fixing the accidental comment bug on `e2e/run.js:31`, `npm run test:e2e` still fails preflight because `e2e/run.js` predates `database/test-db-guard.js`.
- **Scope:** Refactor `e2e/run.js` to use `guard.buildTestEnv`, require `TEST_DB_*` (defaulting `blue_carbon_mrv_e2e_test` on explicit disposable target or marked instance), and execute `e2e/browser.spec.js` cleanly with Playwright/Chromium.
- **Why Claude Pro Should Handle It:** Requires E2E harness alignment + Playwright/Chromium environment execution and browser DOM inspection.
- **Files / Modules:** `e2e/run.js`, `e2e/browser.spec.js`, `database/test-db-guard.js`.
- **Dependencies:** Playwright Chromium + isolated Postgres instance.
- **Acceptance Criteria:** `npm run test:e2e` passes all `browser.spec.js` checks against an isolated marked `*_test` database, refusing unmarked/non-loopback targets identically to `backend/tests/run.js`.
- **Risks & Safeguards:** Never weaken `test-db-guard.js` rules (`*_test` suffix, loopback, marker) to make E2E pass; update `e2e/run.js` to comply strictly with the guard.

---

## Task 4 — Public EVM RPC Scalability (`deployBlock` Log Range) & Testnet Deployment Verification

- **Priority:** P2 Medium
- **Expected Impact:** Prevents `eth_getLogs` block-range timeouts on public EVM RPCs (Sepolia/Amoy) when reconstructing role holders or recovering events.
- **Evidence:**
  - `backend/src/services/chain.js:220` calls `this.readContract.queryFilter(this.readContract.filters.RoleChanged(), 0)` from block `0` instead of `this.deployBlock || 0`.
  - `backend/src/services/chain.js:189,195,200` call `queryFilter(..., this.deployBlock || 0)` across the entire range since deployment in one unbounded RPC request, which Alchemy/Infura/public nodes reject above 10,000 blocks.
  - `backend/src/services/chain.js:172-181`: In `CHAIN_MODE=keys`, holder transfers/retirements fail permanently unless client-side signing or delegated registry authorization is explicitly handled in UI/API docs.
- **Problem:** Deploying `BlueCarbonRegistry.sol` to a public testnet will cause `GET /api/chain/roles`, `consistency.check()`, and `chainOps` probe recovery to fail RPC log limits over time.
- **Scope:** Implement a paginated `queryFilterRange(filter, fromBlock, toBlock, chunkSize = 5000)` helper in `chain.js` used by `roleHolders`, `findRefEvent`, `findEvents`, and `allRefEvents`, starting from `this.deployBlock || 0`. Verify `CHAIN_MODE=keys` UX messaging in frontend when holder-signed transfers are disabled.
- **Why Claude Pro Should Handle It:** Involves RPC pagination edge cases, unit tests with mocked block ranges, and clear production deployment runbooks.
- **Files / Modules:** `backend/src/services/chain.js`, `backend/tests/recovery.test.js`, `docs/OPERATIONS.md`.
- **Dependencies:** Mocked/forked RPC unit tests; optional user-authorized testnet RPC.
- **Acceptance Criteria:** All `queryFilter` calls start at `this.deployBlock || 0` and paginate bounded block windows; tests verify multi-chunk log aggregation without errors.
- **Risks & Safeguards:** Never commit deployer private keys or auto-deploy to public chains without explicit user approval.

---

## Task 5 — IPFS Encryption Privacy Guard & Concurrent Pin Claim Locking

- **Priority:** P2 Medium
- **Expected Impact:** Prevents accidental public exposure of unencrypted field evidence/EXIF GPS on Pinata/IPFS and eliminates duplicate pinning races.
- **Evidence:**
  - `backend/src/services/ipfs.js:9,60` pins the exact stored bytes; if `IPFS_PROVIDER=pinata` and `EVIDENCE_ENCRYPTION=off`, unencrypted images (with GPS EXIF) become publicly accessible via CID gateways.
  - `backend/src/services/ipfs.js:56-88`: `evidence.add()` schedules `setImmediate(() => ipfs.attempt(e.id))` while `processPending()` runs periodically (`index.js:38`) without row locking (`FOR UPDATE SKIP LOCKED`), allowing two concurrent attempts on the same evidence ID.
- **Problem:** Dual-execution wastes Pinata API quota and increments `ipfs_attempts` inaccurately; unencrypted IPFS pinning creates PII/location leakage risk.
- **Scope:**
  - Add a configuration warning/production guard in `config.js` / `ipfs.js` when `ipfs.provider === "pinata"` and `encryption.mode === "off"` (or require `ALLOW_UNENCRYPTED_IPFS=1` override in production).
  - Add atomic claiming (`ipfs_status` lock or `FOR UPDATE SKIP LOCKED` / in-process `Set`) in `ipfs.attempt` and `processPending`.
- **Why Claude Pro Should Handle It:** Requires careful policy decision with user deployment configs (`render.yaml`) plus concurrency regression tests (`ipfs.test.js`).
- **Files / Modules:** `backend/src/services/ipfs.js`, `backend/src/config.js`, `backend/tests/ipfs.test.js`.
- **Dependencies:** `backend/tests/helpers/kubo.js`.
- **Acceptance Criteria:** Concurrent `attempt(id)` and `processPending()` never double-increment `ipfs_attempts` or double-pin; production config clearly flags/blocks unencrypted public Pinata uploads unless explicitly acknowledged.
- **Risks & Safeguards:** Ensure test suite (`ipfs.test.js`) updates cleanly without weakening Kubo hash verification.

---

## Task 6 — Hosted Render / Supabase Live Cutover Verification (User-Authorized Gate)

- **Priority:** P0/P1 Operational Blocker (Awaiting User Dashboard & Push Authorization)
- **Expected Impact:** Brings the hosted backend `https://blueledger-backend-k4rg.onrender.com` and Vercel proxy `https://blueledger-sigma.vercel.app` online end-to-end at $0/month.
- **Evidence:** See [`docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md`](RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md). All local code fixes (`/health` vs `/ready`, `ECONNUNREACH` mapping, `chain.js` production guard) are verified locally, while hosted Render still awaits:
  1. Suspending duplicate `blueledger-backend-d9e5` service.
  2. Updating `DATABASE_URL` to Supabase IPv4 Session Pooler (`port 5432`).
  3. Explicit user authorization to commit, push to `origin/main`, and trigger deploy.
- **Why Claude Pro / Operator Should Handle It:** External network push, production environment variable updates, and live smoke verification require explicit user authorization.
- **Acceptance Criteria:** Live `GET /health` returns HTTP 200, live `GET /ready` returns HTTP 200 `{ database: "connected" }`, and Vercel frontend login/overview works against Render.

---

## Task 7 — Upload Streaming & Scale Verification (`multer` & `audit.verifyChain`)

- **Priority:** P3 Low
- **Expected Impact:** Improves memory resilience under concurrent 25–100MB uploads and keeps `/api/audit/verify` O(1) memory on large audit logs.
- **Evidence:** `backend/src/routes/index.js:38` uses `multer.memoryStorage()` up to 100MB (`Math.max(cfg.maxUploadBytes, 100 * 1048576)`), and `backend/src/services/audit.js:43` loads the entire `audit_logs` table via `SELECT * FROM audit_logs ORDER BY id`.
- **Scope:** Stream `multer` temp files to `os.tmpdir()` (`diskStorage` with `finally` cleanup) and iterate `audit_logs` in paged `id > lastId LIMIT 1000` batches inside `verifyChain()`.
- **Acceptance Criteria:** Peak RSS stays bounded on large uploads and `audit.verifyChain()` verifies multi-batch logs cleanly (`audit.test.js`).

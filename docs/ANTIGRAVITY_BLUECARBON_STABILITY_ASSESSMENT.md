# Antigravity Blue Carbon Registry/MRV — Stability Assessment

**Assessment Date:** 2026-11-26  
**Repository Baseline:** `E:\Projects\blue-carbon-registry-mrv-v3-wip` (HEAD `9e98a1a` + verified sprint remediation)  
**Rating Scale:** `Stable` | `Mostly stable` | `Needs work` | `Critical issue`

---

## Summary Scorecard

| Subsystem / Area | Rating | Summary Basis |
|---|---|---|
| **Solidity** | **Stable** | Compiled under 0.8.20 (`optimizer: 200`); 50/50 tests passing; separation of duties, replay protection, batch freezes, and supply invariants enforced. |
| **Blockchain Logic** | **Mostly stable** | Outbox state machine (`chainOps.js`) with crash/reorg recovery is strong; lacks a REST endpoint for `CREDIT_FREEZE` and `roleHolders` queries from block `0` (public-RPC risk). |
| **MRV Integrity** | **Stable** | IPCC 2013 Tier 1 pure calculations (`carbon.js`), non-overlapping periods, independent review hash-binding (`methodology.js`), and cross-API `cancelled_tonnes` accounting verified. |
| **Backend** | **Mostly stable** | 204+ tests pass cleanly; decoupling `/health` from `/ready` fixed Render timeout; idempotency, reservations, encryption collisions, and `ECONNUNREACH` mapping fixed. Memory-buffered `multer` uploads and in-memory rate limits are single-instance scoped. |
| **Database** | **Stable** | 11 migrations apply deterministically with foreign keys, check constraints, unique credit-per-record constraint, and append-only audit log trigger (`audit_logs`). |
| **Database Safety** | **Stable** | Fail-closed `database/test-db-guard.js` enforces loopback-only, `*_test` suffix, `TEST_DB_ALLOW_RESET`, and server-side disposable marker before any `--reset`; `seed.js` now refuses remote/URL targets. |
| **IPFS** | **Mostly stable** | Fetch-back hash verification (`VERIFY_FAILED` on mismatch) and bounded jittered exponential backoff verified; `Kubo` / `Pinata` tests use emulator unless real binary/key provided; unencrypted public pinning risk remains if `EVIDENCE_ENCRYPTION=off`. |
| **Android** | **Needs work** | Kotlin codebase builds (`assembleDebug`) and passes 18 unit test executions (debug/release), and critical API contract (`CreateRecordRequest`, `UserDto`), `SyncWorker` orphan/idempotency, log redaction, and fake-GPS fallback defects are fixed—but real CameraX photo capture, runtime UI integration, and Room migration safety (`fallbackToDestructiveMigration`) are unverified on hardware/emulator. |
| **Integration Consistency** | **Mostly stable** | PostgreSQL <-> Hardhat EVM consistency checker (`consistency.js`) passes; cancellation replay and mixed retirement/cancellation states now match contract invariants; `CREDIT_FREEZE` API exposure and `e2e/run.js` test-DB guard alignment remain open. |
| **Security** | **Mostly stable** | Strong JWT revocation (`token_version`), bcrypt timing defense, strict CSP/XSS escaping, magic-number upload checks, CSV formula protection, and `HttpLoggingInterceptor` credential redaction; KeyStore fallback to plaintext prefs on Android and unauthenticated `/api/organizations` list remain minor/medium exposures. |
| **CI** | **Mostly stable** | `.github/workflows/ci.yml` executes secret scan, contract tests, backend tests with `mark-test-db.js`, frontend checks, and native Android debug build cleanly; modified `ci.yml` with `TEST_DB_*` awaits next push for live GitHub Actions confirmation. |
| **Testing** | **Mostly stable** | High coverage across contracts (50 tests), frontend static/contrast (28 files / 23 pairs), backend integration (204+ tests), and DB guard unit tests (5 tests); Kubo/ClamAV rely on local protocol emulators in CI, Android emulator tests (`androidTest`) are absent, and Playwright E2E runner needs alignment with `test-db-guard`. |
| **Documentation** | **Mostly stable** | Extensive traceability, methodology, security, diagnostic, and database safety reports exist; legacy references in `V3-PROGRESS.md` / `README.md` (mentioning old V2/Java labels or unguarded `db:reset`) lag behind current code. |

---

## Detailed Evidence & Notes

### 1. Solidity & Blockchain Logic
- **Evidence:** `blockchain/contracts/BlueCarbonRegistry.sol` passes 50 unit and adversarial tests (`npm --prefix blockchain test`). Checked arithmetic (`^0.8.20`), single-use `usedRef`, two-step `proposeAdmin`/`acceptAdmin`, and separation of duties (`msg.sender != r.verifier`) hold.
- **Why Blockchain Logic is "Mostly stable" rather than "Stable":** No testnet/mainnet deployment exists yet (`blockchain/deployments/` empty). `chain.roleHolders()` passes start block `0` to `queryFilter` which fails on strict public RPC log-range caps (`eth_getLogs`), and `CREDIT_FREEZE` (`setBatchFrozen`) has a handler in `chainHandlers.js` without an API route.

### 2. MRV Integrity
- **Evidence:** Deterministic Tier 1 calculations reconciled against IPCC 2013 Wetlands Supplement tables (`carbon.test.js`). Prior divergence between contract `outstanding()` and backend `reports.js`/`registry.js`/`insights.js` (missing `cancelled_tonnes`) is fixed and regression-tested. Scientific accreditation remains `PENDING_REVIEW` in software governance (`methodology.js`).

### 3. Backend, Database & Database Safety
- **Evidence:** All 11 migrations apply cleanly on a throwaway PostgreSQL 18.6 cluster (`127.0.0.1:55432`). `database/test-db-guard.js` refuses non-loopback hosts, missing `*_test` suffix, `DATABASE_URL`/`POSTGRES_URL`/`SUPABASE_DATABASE_URL`, missing `TEST_DB_ALLOW_RESET`, or unmarked databases (verified via `db-guard.test.js` + live runner preflight). `database/seed.js` now refuses connection-string targets and non-loopback hosts.

### 4. Android (`android/`)
- **Evidence:** Compiles (`./gradlew.bat assembleDebug`, exit 0) and passes JVM unit tests (`./gradlew.bat test`, 9 debug + 9 release, exit 0) under OpenJDK 21.0.9.
- **Why "Needs work":** No physical device or emulator (`adb devices` unverified here) has exercised Compose screens, Room persistence, CameraX image capture (still a valid minimal PNG stub awaiting CameraX `ImageCapture` activity wiring), or live `SyncWorker` sync against a running Express API.

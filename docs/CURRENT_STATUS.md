# BlueLedger (Blue Carbon Registry & MRV System) — Current Project Status

**Last Updated:** 2026-12-05 (CP-02.2 re-review)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  
**Git Branch / HEAD:** `main` @ `9e98a1a` (tracking `origin/main` = `https://github.com/Subodh-17/Blueledger`)  
**Working Tree State:** Contains preserved backend/database/CI fixes, Task 1 Android CameraX + Room migration + Keystore Auth + F-01..F-07 remediation, and CP-02 fixes for F-08, F-10, F-11, F-12, F-13, F-15, F-16, F-20, and E12 (**nothing staged, committed, pushed, or deployed**).  
**Android Task 1 / CP-02 Status:** Task 1 remained **open** after the independent review (`REJECT: ANDROID TASK REMAINS OPEN`, P0 F-01 and P1 F-02/F-03/F-04) and subsequent reviewer self-remediation of F-01..F-07. CP-02 has now remediated and verified F-08, F-10, F-11, F-12, F-13, F-15, F-16, F-20, and E12. The **CP-02.1 independent review (2026-12-05) returned REJECT**: P1 C-01 (EXIF-rotated evidence stretched on API 28+) and missing pre-fix evidence. **CP-02.2** fixed C-01, C-04, C-05, C-07, C-08, C-10 and a session-expiry notice defect (see `docs/ANDROID_CP02_2_REMEDIATION_REPORT.md`). C-03 (legacy rows) now has a user-visible recovery count and notice. The **CP-02.2 re-review (2026-12-05) accepted Android Task 1: `PASS WITH LIMITATIONS`** (no P0/P1/P2 defect in the CP-02.2 code; see `E:\Projects\logistics_reviews\BLUELEDGER_CP02_2_INDEPENDENT_REVIEW\`). That re-review ran in the implementing session, so it isn't fully independent; a reviewer who didn't write the fix should repeat the C-01 and C-08 checks before release. **The app is not release-ready:** signing, a run of the minified APK, live endpoint verification, physical devices / API 26-35 orientation, the C-02 backend proposal and a C-03 administrator procedure are still open.

---

## 1. Preserved Project History (Chronological)

1. **V2 Baseline -> V3 Increment 1–2 (`V3-PROGRESS.md`, `SIH25038_INCREMENT_2_REPORT.md`):**
   - Core PostgreSQL schema (`001`–`010`), IPCC 2013 Wetlands Supplement Tier 1 engine, durable blockchain outbox (`chainOps.js` / `chainHandlers.js`), hash-chained append-only audit log (`audit.js`), GeoJSON/species ingestion, disputes, IPFS verification, and ClamAV integration.
2. **V3 Increment 3–4 (`SIH25038_INCREMENT_4_FINAL_AUDIT.md`, `docs/BLUELEDGER_RELEASE_REPORT.md`):**
   - Contract-level `setBatchFrozen` & `cancelCredits` (`BlueCarbonRegistry.sol`, migration `011`), native Kotlin Android field app (`android/`), GitHub Actions CI (`ci.yml`), Vercel frontend deployment (`https://blueledger-sigma.vercel.app`), and hosted CI verification (`40312609475`).
3. **Render Deployment Diagnosis (`docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md`):**
   - Decoupled `GET /health` (liveness) from `GET /ready` (DB readiness) and hardened `deploymentFile` resolution for `blueledger-backend-k4rg`.
4. **Test Database Safety Isolation (`docs/TEST_DATABASE_SAFETY_REPORT.md`):**
   - Added fail-closed `database/test-db-guard.js`, `database/mark-test-db.js`, `backend/tests/db-guard.test.js`, and isolated `TEST_DB_*` config.
5. **2026-11-26 Full Audit, Security, Stability & Bug Fix Sprint:**
   - Fixed P1/P2/P3 defects in `CREDIT_CANCEL`, terminal status transitions, reporting totals, multi-project file encryption collisions, validation, and initial Android API/sync/security gaps.
6. **2026-12-04 Task 1 Android Sprint & Independent Review Rejection (`E:\Projects\blue-carbon-registry-mrv-v3_reviews\ANDROID_TASK_1\`):**
   - Implemented CameraX `Preview`+`ImageCapture`, Room `1 -> 2` migration, and fail-closed Keystore credential storage (`16/16` unit, `9/9` emulator tests).
   - Independent review returned **REJECT** (P0 `F-01` parent `INSERT OR REPLACE` cascade delete; P1 `F-02` 409 evidence retry, `F-03` 401 terminal failure, `F-04` stale GPS; P2 `F-05..F-14`). The reviewer subsequently remediated `F-01..F-07`, `F-09`, `F-17` (`21/21` unit, `20/20` emulator tests), leaving `F-08` and `F-10..F-14` open.
7. **2026-12-04 Android CP-02 Shared-Device Security, Evidence Integrity & Release Readiness Sprint:**
   - **F-10 (P1):** Bumped Room to `version = 3` (`MIGRATION_2_3`, exported `3.json`, legacy pre-v3 rows quarantined with `ownerUserId = ''`), added `user_projects` assignment mapping (preserving parent `local_projects` on refresh), enforced immutable `ownerUserId` across `LocalRecord`/`LocalEvidence`/DAOs/repositories/`files/evidence/user_<id>/`, wired atomic `sessionEpoch` + `SessionChangedException` request pinning + WorkManager job cancellation on logout/expiry.
   - **F-12 (P1):** Verified backend contract (`evidence.js` computes server hash independently, ignores client `sha256` & `accuracyMeters`); enforced pre-upload disk SHA-256 re-verification (`INTEGRITY_MISMATCH`), strict GPS accuracy (`0 < acc <= 15m`), and post-upload server `sha256`/record verification in `SyncWorker`; documented backend change proposal in `docs/ANDROID_CP02_EVIDENCE_INTEGRITY_REPORT.md`.
   - **F-08 (P1):** Persisted `clientRef`, added `GET /api/records/{id}` & `GET /api/records?projectId=&mine=1` verification on HTTP `409` so genuine lost submit responses recover to `SYNCED` while unrelated/inactive/wrong-ref conflicts mark `SYNC_FAILED` without data loss.
   - **F-11 / F-16 (P1/P3):** Added bounded subsampling (`MAX_DECODE_PIXELS = 4_500_000L`), API 28+ native `ImageDecoder` target-size decoding, `RGB_565` fallback, preview subsampling, `ImageMemoryException` OOM protection, and guaranteed temp/partial file cleanup on cancel or error.
   - **F-13 / F-20 (P1/P3):** Configured per-build-type validated endpoints (`https://blueledger-backend-k4rg.onrender.com/` for release via `build.gradle` + `ServerConfig.kt`), moved cleartext loopback rules exclusively to `src/debug/res/xml/network_security_config.xml`, enabled R8 `minifyEnabled true` + `shrinkResources true` + keep rules (`proguard-rules.pro`), and added `data_extraction_rules.xml`.
   - **E12 / F-15 (P2/P3):** Added real CameraX `takePicture` JPEG capture/EXIF/Retake-delete/Confirm-dedup/failure-preservation/permission-denied UI tests + `"Open Settings"` recovery button.
8. **2026-12-05 CP-02.1 Independent Review (`E:\Projects\logistics_reviews\BLUELEDGER_CP02_1_INDEPENDENT_REVIEW\`) and CP-02.2 Remediation:**
   - Review verdict **REJECT** (P1 C-01 stretched portrait evidence from the CP-02 `ImageDecoder` path; P2 C-08 unverifiable pre-fix evidence and untested production sync wiring; P2 C-02 server ignores GPS accuracy/client hash; P2 C-03 silent legacy-row quarantine).
   - CP-02.2: displayed-size `ImageDecoder` targeting + full EXIF matrix on the fallback path (C-01), structural JPEG validation (C-07), fail-closed 409 identity matching (C-04), integrity rejections kept on retry (C-05), `SyncWorker.runSessionScopedSync` + `SessionPinnedApiFactory` tested directly incl. WorkManager cancellation (C-08), doc/comment corrections (C-10), the expiry notice no longer erased by session reads, and a legacy-data recovery count/notice on Projects and Sync Queue (C-03). Fail-before/pass-after logs in `docs/evidence/cp02_2/`.
9. **2026-12-05 CP-02.2 Re-review (`E:\Projects\logistics_reviews\BLUELEDGER_CP02_2_INDEPENDENT_REVIEW\`):**
   - Verdict for Task 1: **PASS WITH LIMITATIONS**. Release: **not ready**.
   - Independence caveat: run in the implementing session; it re-executed checks rather than trusting the report.
   - Reproduced in an isolated copy (`applicationId org.bluecarbon.mrv.cp022review`): 58/58 instrumented, 35/35 debug and 35/35 release unit tests.
   - Fail-before re-executed for the two fixes whose red evidence was missing (fallback TRANSPOSE/TRANSVERSE matrix, session-expiry notice): 3/3 targeted tests failed against the reverted code.
   - Probes: EXIF flips 2 and 4 correct on both paths (8/8 orientations on API 36), `doWork` adapter OK, structure scan 337 ms on a 12 MB JPEG.
   - New findings (none block Task 1): R-02 (P2, release) API 28-35 orientation unverified; R-08 (P2) no C-03 administrator procedure; P3: R-01 ineffective post-decode size guard, R-03 strict validator, R-04 flips not in suite, R-05 residual untested wiring, R-06 missing red XML, R-07 no remove/recapture for integrity-rejected photos, R-09 JPEG scan on the main thread in `attachEvidence`.
   - Preservation: 101/101 baseline files hash-identical, nothing staged, HEAD unchanged.

---

## 2. Verified Baseline Today

| Subsystem | Verification Run | Result |
|---|---|---|
| **Solidity (`blockchain/`)** | *(Prior session 2026-11-26; unmodified today)* `npm --prefix blockchain test` | **50 / 50 passing** |
| **Backend (`backend/`)** | *(Prior session 2026-11-26; unmodified today)* `npm --prefix backend test` | **204 / 204 passing** |
| **DB Guard Unit Tests** | *(Re-run 2026-12-04 CP-02)* `node --test backend/tests/db-guard.test.js` | **5 / 5 passing** (`exit 0`) |
| **Frontend Static Audit** | *(Re-run 2026-12-04 CP-02)* `node scripts/check-frontend.js` | **PASS** (28 files, 23 WCAG pairs, `exit 0`) |
| **Android JVM Unit Tests & Builds** | *(2026-12-05 post final CP-02.2 edit, Android Studio JBR, `--offline`)* `.\gradlew.bat testDebugUnitTest testReleaseUnitTest assembleRelease` | **35 / 35 debug + 35 / 35 release passing** (`0` failed); R8-minified `app-release-unsigned.apk` builds (**unsigned; never executed**) |
| **Android Emulator Instrumented Tests** | *(2026-12-05 post final CP-02.2 edit, `Medium_Phone_API_36.1` API 36)* `.\gradlew.bat connectedDebugAndroidTest` | **58 / 58 passing** (`0` failed; +14 image orientation/truncation, +4 production sync wiring, +3 sync identity/requeue, +4 legacy recovery notice) |
| **Pre-CP02 Regression Failure Check** | *(Isolated `scratch/android_pre_cp02`)* Unit (`PreCp02RegressionUnitTest`) + Emulator (`PreCp02RegressionInstrumentedTest`) | Reported 5/5 failed; **evidence not preserved, unverifiable** (CP-02.1 review C-08) |
| **CP-02.2 Fail-Before Checks** | New tests against unfixed code / pre-CP-02.2 source snapshot (`docs/evidence/cp02_2/`) | Orientation: **5/8 failed** before, 14/14 pass after; identity/requeue: **3/3 failed** before, pass after; wiring test exposed expiry-notice defect, fixed |
| **CP-02.2 Re-review Reproduction** | *(2026-12-05, isolated copy outside the repo, `Medium_Phone_API_36.1`)* full suites + reverted-fix red check + 4 probes | **58 / 58** instrumented, **35 / 35** debug + release unit; reverted fixes: **3/3 targeted failures**; API 36 only (no other system image installed) |

---

## 3. Open Items & Handoff

- **CP-02 Shared-Device Security (`F-10`):** [`docs/ANDROID_CP02_SHARED_DEVICE_SECURITY_REPORT.md`](ANDROID_CP02_SHARED_DEVICE_SECURITY_REPORT.md)
- **CP-02 Evidence Integrity (`F-12`, `E12`):** [`docs/ANDROID_CP02_EVIDENCE_INTEGRITY_REPORT.md`](ANDROID_CP02_EVIDENCE_INTEGRITY_REPORT.md)
- **CP-02 Sync & Submit Idempotency (`F-08`):** [`docs/ANDROID_CP02_SYNC_IDEMPOTENCY_REPORT.md`](ANDROID_CP02_SYNC_IDEMPOTENCY_REPORT.md)
- **CP-02 Memory & Release Config (`F-11`, `F-13`):** [`docs/ANDROID_CP02_MEMORY_AND_RELEASE_REPORT.md`](ANDROID_CP02_MEMORY_AND_RELEASE_REPORT.md)
- **CP-02 Test Results & Pre-Fix Checks:** [`docs/ANDROID_CP02_TEST_RESULTS.md`](ANDROID_CP02_TEST_RESULTS.md)
- **CP-02 Residual Risks & Backend Proposal:** [`docs/ANDROID_CP02_REMAINING_RISKS.md`](ANDROID_CP02_REMAINING_RISKS.md)
- **Historical Task 1 Review:** `E:\Projects\blue-carbon-registry-mrv-v3_reviews\ANDROID_TASK_1\`
- **CP-02.2 Remediation & Evidence:** [`docs/ANDROID_CP02_2_REMEDIATION_REPORT.md`](ANDROID_CP02_2_REMEDIATION_REPORT.md), `docs/evidence/cp02_2/`
- **CP-02.1 Independent Review:** `E:\Projects\logistics_reviews\BLUELEDGER_CP02_1_INDEPENDENT_REVIEW\`
- **CP-02.2 Re-review (Task 1 accepted with limitations):** `E:\Projects\logistics_reviews\BLUELEDGER_CP02_2_INDEPENDENT_REVIEW\`
- **Immediate Next Step:** [`docs/NEXT_TASK.md`](NEXT_TASK.md)

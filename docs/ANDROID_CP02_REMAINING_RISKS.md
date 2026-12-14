# Android CP-02 Remaining Risks, Backend Dependencies & Physical-Device Gaps

**Date:** 2026-12-04  
**Scope:** Task CP-02 (`android/`) — Honest Residual Risk Disclosure After F-10, F-12, F-08, F-11, F-13, and E12 Remediation  
**Status:** Ready for fresh independent Claude review; **not yet deployed, signed for release, or physical-device tested**.

---

> **Update 2026-12-05 (CP-02.2):** the CP-02.1 independent review returned **REJECT** (P1 C-01: EXIF-rotated evidence stretched on API 28+; missing pre-fix evidence). CP-02.2 fixed C-01, C-04, C-05, C-07, C-08 (production wiring tests), C-10 and an expiry-notice defect, and added a recovery count/notice for quarantined legacy data (C-03); C-02, C-06, C-09 and C-11..C-15 remain open. See [`ANDROID_CP02_2_REMEDIATION_REPORT.md`](ANDROID_CP02_2_REMEDIATION_REPORT.md). The F-11 row below is superseded by that report.

## 1. Independent Review Finding Status Summary

| Finding | Priority | CP-02 Status | Evidence / Basis |
|---|---|---|---|
| **F-01** Project refresh cascade-delete | P0 | **Preserved & Verified** | `@Upsert` + `user_projects` assignment table; `LocalDataPreservationInstrumentedTest` (3/3 pass) |
| **F-02** Duplicate evidence 409 retry | P1 (client) | **Preserved & Verified** | `SyncWorkflowInstrumentedTest` 409 server-copy lookup; backend project-wide 409 unchanged |
| **F-03** 401 session expiry during sync | P1 | **Preserved & Verified** | 3x 401 tests + `SharedDeviceIsolationInstrumentedTest` expiry handover |
| **F-04 / F-09 / F-17** GPS freshness & accuracy | P1/P2 | **Preserved & Verified** | `LocationHelperTest` (8/8 pass) |
| **F-05 / F-06 / F-07** Concurrency, Confirm tap, per-record retry | P2 | **Preserved & Verified** | Mutex + UI debounce + per-record flags |
| **F-08** Idempotent record submission | P1 | **Fixed & Verified** | `GET /api/records/{id}` + `client_ref` / `submitted_by` / `status` verification on `409`; 4 regression tests pass (fail on pre-CP02) |
| **F-10** Shared-device logout & isolation | P1 | **Fixed on Client (Backend Limits Documented)** | Room v3 `ownerUserId`, `user_projects`, epoch-pinned `AuthInterceptor` + `SyncWorker`, WorkManager cancellation; 4 regression tests pass (fail on pre-CP02) |
| **F-11 / F-16** Large-image memory protection & temp cleanup | P1/P3 | **Fixed & Verified** | `ImageDecoder` native scaling on API 28+, `MAX_DECODE_PIXELS` bound, preview `RGB_565`, OOM handling, cancel cleanup; unit + 12 MP tests pass (fail on pre-CP02) |
| **F-12** Evidence SHA-256 & GPS metadata integrity | P1 | **Fixed on Client (Backend Proposal Below)** | Client recomputes SHA-256 immediately pre-upload, enforces valid accuracy `0 < acc <= 15m`, verifies server SHA-256 & record match; fails pre-CP02 |
| **F-13** Release server config, cleartext & R8 | P1 | **Fixed (Signing Externally Required)** | Explicit HTTPS `https://blueledger-backend-k4rg.onrender.com/`, Gradle/runtime validation, debug-only cleartext XML, R8 `minifyEnabled true`, `shrinkResources true` |
| **E12 / F-15** Real CameraX capture tests & settings route | P2/P3 | **Fixed on VirtualScene Emulator** | Real `takePicture` JPEG + EXIF + Retake + Confirm + failure preservation + permission-denied UI/Settings pass on API 36 emulator |
| **F-14** Test realism & coverage | P2 | **Addressed** | Added F-08/F-10/F-12/F-11/F-13/E12 tests + read-time `AEADBadTagException` + `MigrationTestHelper` `2 -> 3` |
| **F-19** Schema migration tracking | P3 | **Largely Closed** | Exported `2.json` and `3.json`; `MigrationTestHelper` verifies `2 -> 3` using schema artifact (`1.json` remains absent from v1 history; downgrade intentionally unsupported) |
| **F-20** Device-to-device data extraction | P3 | **Fixed** | Added `android:dataExtractionRules="@xml/data_extraction_rules"` excluding files, DB, and prefs |

---

## 2. Backend Contract & Operational Limitations (Out-of-Scope to Edit Directly)

1. **Client `sha256` & `accuracyMeters` Not Enforced on Backend `POST /api/evidence` (`F-12`):**
   - `backend/src/services/evidence.js:21-36` ignores `body.sha256` and `body.accuracyMeters`.
   - Client now protects against pre-upload disk tampering and server response mismatch/omission, but an adversarial/modified client could still upload an unverified hash without server-side comparison until the backend change proposal in `ANDROID_CP02_EVIDENCE_INTEGRITY_REPORT.md` is reviewed and applied.
2. **Global Token Revocation & No Refresh Tokens (`F-22`, `F-03`):**
   - `POST /api/auth/logout` bumps `users.token_version`, revoking all sessions globally for that account and failing silently if the device is offline during logout.
3. **Cross-User Project-Wide Duplicate Image Rejection (`evidence.js:72`):**
   - Backend uniqueness constraint on `(sha256, project_id)` applies across all users of a project; two separate field officers cannot upload the exact same photo byte-for-byte to the same project.
4. **Remote Records `status == SUBMITTED` Conflict Without Explicit Idempotency Key Header:**
   - Resolved safely via `GET /api/records/{id}` checking `client_ref`, `submitted_by`, and server `status`; safe when backend returns `client_ref` and `submitted_by` (verified in `records.js` `SELECT r.*`).

---

## 3. Physical-Device & Operational Release Gaps (Cannot Be Verified in Emulator)

1. **Physical Camera Hardware & High-Megapixel ISP Behavior (`R-11`, `E12`):**
   - Emulator `virtualscene` proves CameraX `Preview`/`ImageCapture` API flow and JPEG creation, NOT real CMOS sensors (48–200 MP hardware JPEG decoding pressure under low-RAM 2 GB phones, low-light autofocus latency, hardware-specific EXIF orientation quirks).
2. **Real Satellite GNSS Under Mangrove Canopy (`R-24`):**
   - `30s` fix age and `15m` horizontal accuracy thresholds were tested cleanly via unit/instrumented tests, not measured outdoors under dense coastal canopy.
3. **Pre-API 31 Devices (`API 26–30`), OEM Battery Killers & Lock-Screen Keystore Changes:**
   - Instrumented tests ran solely on `Medium_Phone_API_36.1` (API 36). Deprecated `isFromMockProvider` (`API < 31`), `BitmapFactory` API 26–27 fallback path (`Build.VERSION.SDK_INT < 28`), StrongBox / real Keystore biometric/PIN reset invalidation, and WorkManager Doze execution on OEM ROMs remain untested on real hardware.
4. **Release Signing Keystore & R8 Smoke Test on Device:**
   - `assembleRelease` enables R8 (`minifyEnabled true`) and builds `app-release-unsigned.apk` against `https://blueledger-backend-k4rg.onrender.com/`, but no signing keystore is committed or configured, and the minified release APK has not been executed end-to-end on a device against the live Render backend.
5. **Live Production Backend Deployment Readiness (`Task 6`):**
   - Release endpoint `https://blueledger-backend-k4rg.onrender.com/` depends on Task 6 Render/Supabase cutover verification before live field deployment.
6. **Low-Severity Non-Android Open Items (`F-18`, `F-21`, `F-23`):**
   - Backend `evidence.js:81` still stores date-only `captureDate` as UTC midnight while EXIF carries local timestamp + `OffsetTimeOriginal` (`F-18`); `androidx.security:security-crypto:1.1.0-alpha06` stays on alpha dependency and initializes at `Application.onCreate` (`F-21`); `androidx.test:rules` remains `1.6.1` alongside `core`/`runner` `1.7.0` (`F-23`).

---

## 4. Recommended Acceptance & Next Gate

- **Do not declare Android Task 1 / CP-02 finally accepted yet:** submit this CP-02 worktree for a **fresh independent Claude review** of all findings (`F-01`..`F-20`), release config, and 33/33 emulator + 29/29 unit test results before staging/committing or moving to physical-device QA and backend Task 2 (`POST /api/credits/:id/freeze`).

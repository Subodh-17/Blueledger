# Android CP-02 Verification & Regression Test Results

**Date:** 2026-12-04  
**AVD:** `Medium_Phone_API_36.1` (Android 16 / API 36, `x86_64`, `-camera-back virtualscene`, `hw.gps=yes`, `-no-snapshot-save`, `-gpu swiftshader_indirect`)  
**Java Toolchain:** OpenJDK `21.0.9` (`JAVA_HOME = C:\Program Files\Android\Android Studio\jbr`)  
**Workspace Status:** All checks below were executed **after the final edit** to the workspace.

---

## 1. Post-Fix Verification Matrix

| Gate | Exact Command | Exit Code | Tests Run | Passed | Failed | Skipped | Notes |
|---|---|---|---|---|---|---|---|
| **Android Debug Build + Unit Tests** | `.\gradlew.bat testDebugUnitTest assembleDebug --console=plain` | `0` | `29` | `29` | `0` | `0` | Exported Room schema `3.json`; `app-debug.apk` (`21,634,788` bytes) |
| **Android Release Build + LintVital + Unit Tests** | `.\gradlew.bat testReleaseUnitTest assembleRelease --console=plain` | `0` | `29` | `29` | `0` | `0` | `minifyEnabled true`, `shrinkResources true`, HTTPS release `BASE_URL`, `lintVitalRelease` clean; `app-release-unsigned.apk` (`2,753,067` bytes) |
| **Android 16 Emulator Instrumented Suite** | `.\gradlew.bat connectedDebugAndroidTest --console=plain` | `0` | `33` | `33` | `0` | `0` | Ran on `Medium_Phone_API_36.1(AVD) - 16` (`17.17s` suite execution) |
| **Frontend Static Audit** | `node scripts/check-frontend.js` | `0` | `28 files` | `PASS` | `0` | `0` | 19 ES modules, 23 WCAG contrast pairs |
| **DB Guard Unit Tests** | `node --test backend/tests/db-guard.test.js` | `0` | `5` | `5` | `0` | `0` | Zero database modifications |
| **Gradle F-13 Negative URL Checks** | `.\gradlew.bat tasks -PBLUELEDGER_RELEASE_BASE_URL=...` (`http://10.0.2.2:4000/`, `""`, `https://localhost:4000/`) | `1` (expected) | `3` | `3` rejected | `0` | `0` | Build fails clearly when HTTP, empty, or loopback URL is supplied for release |
| **Working Tree Diff Check** | `git diff --check` | `0` | — | `PASS` | — | — | Zero non-Android files modified in CP-02 (`24` non-Android files match pre-CP-02 baseline) |

---

## 2. Unit Test Suite Breakdown (`29 / 29` Debug & Release)

| Test Class | Count | Status | Coverage |
|---|---|---|---|
| `AuthRepositoryTest` | `6` | PASS | Keystore token storage, `refreshSession`, fail-closed Keystore/corruption, 401 revocation, `logoutAndRevoke`, repeated login/logout cycles, `sessionEpoch` invalidation callbacks |
| `CryptoUtilsTest` | `3` | PASS | SHA-256 digests |
| `ImageEvidenceHelperUnitTest` | `3` | PASS | Bounded `calculateSampleSize` (`4000x3000 -> 2`, `8000x6000 -> 4`, `12000x9000 -> 8`), aspect-ratio bounds (`<= 1920`), JPEG magic-byte validation (`FF D8 FF`) |
| `LocationHelperTest` | `8` | PASS | Freshness (`<= 30s`), mock detection, reported accuracy (`hasAccuracy`, `> 0f`, `<= 15m`), NaN/bounds rejection |
| `ModelsSerializationTest` | `4` | PASS | Request serialization & real backend snake_case / numeric ID deserialization (`submitted_by`, `client_ref`, `location_accuracy_m`, `EvidenceDto`) |
| `ServerConfigUnitTest` | `5` | PASS | Debug loopback/HTTPS acceptance, documented release HTTPS acceptance, missing/blank/invalid URL errors, HTTP/localhost/RFC1918 rejection in release, `BuildConfig.BASE_URL` verification |

---

## 3. Emulator Instrumented Suite Breakdown (`33 / 33` on `Medium_Phone_API_36.1`)

| Suite / Case | Duration | Status | Finding(s) Covered |
|---|---|---|---|
| `AuthKeystoreInstrumentedTest.realAndroidKeystore_encryptsTokenOnDisk_purgesLegacyFallback_andClearsOnLogout` | `0.315s` | PASS | F-21 / Auth C1-C4 |
| `AuthKeystoreInstrumentedTest.corruptedCiphertext_atOpenOrReadTime_andKeystoreUnavailable_failClosedWithoutPlaintextFallback` | `0.080s` | PASS | F-14 (read-time `AEADBadTagException`) |
| `CameraAndEvidenceInstrumentedTest.processCapturedJpeg_handlesLarge12MpWithExifRotationAndSizeLimit` | `1.537s` | PASS | F-11 (12 MP EXIF-rotated decode/compression) |
| `CameraAndEvidenceInstrumentedTest.realCameraXCapture_producesExifJpeg_retakeDeletes_confirmDeduplicates_andFailurePreservesExisting` | `8.969s` | PASS | E12, F-11, F-16 (real CameraX `takePicture` JPEG + EXIF + Retake delete + Confirm + failure preservation + temp cleanup) |
| `CameraAndEvidenceInstrumentedTest.evidenceRepository_rejectsOversizeInvalidGpsAndZeroAccuracy` | `0.386s` | PASS | F-12 |
| `CameraPermissionDeniedInstrumentedTest.missingPermissions_rendersRemediationAndSettingsButtonWithoutCrashOrSync` | `0.664s` | PASS | E12 / F-15 (`Permissions Required` + `Open Settings`) |
| `LocalDataPreservationInstrumentedTest` (3 tests) | `0.186s` | PASS | F-01 (`refreshProjects`, `upsertProjects`, `insertRecord` abort) |
| `RoomMigrationTest.migrate1To3_preservesRecordsSyncStateRemoteIdsEvidenceAndQuarantinesUnownedLegacyRows` | `0.099s` | PASS | B1-B11, F-10 legacy quarantine |
| `RoomMigrationTest.migrate2To3_usingExportedSchema_preservesDataAndAddsOwnershipColumns` | `0.100s` | PASS | F-19 (`MigrationTestHelper` with `2.json` -> `3.json`) |
| `SharedDeviceIsolationInstrumentedTest.workerA_logoutThenWorkerB_login_isolatesQueueAndResumesForWorkerA` | `0.689s` | PASS | F-10 handover & resume |
| `SharedDeviceIsolationInstrumentedTest.expiredSession401_followedByWorkerBLogin_doesNotUploadWorkerARecord` | `0.134s` | PASS | F-10 + F-03 expiry handover |
| `SharedDeviceIsolationInstrumentedTest.logoutWhileSyncInProgress_immediatelyAbortsUploadAndNeverUsesNextUsersToken` | `0.133s` | PASS | F-10 logout/upload concurrency race |
| `SharedDeviceIsolationInstrumentedTest.processRestartAndRepeatedCycles_preserveEncryptedSessionIsolationAndRejectUnauthenticatedWrites` | `0.228s` | PASS | F-10 restart & repeated login/logout |
| `SyncWorkflowInstrumentedTest` (18 tests) | `3.310s` | PASS | F-02, F-03, F-05, F-06, F-07, F-08 (`409` submit resolution, lost create, draft/wrong-`clientRef` rejection, 5xx/401 lookup), F-12 (`INTEGRITY_MISMATCH`, `SERVER_HASH_MISMATCH`, `MISSING_SERVER_SHA256`, `INVALID_GPS_METADATA`) |

---

## 4. Pre-Fix Failure Verification (Isolated Copy `scratch/android_pre_cp02`)

> **CP-02.1 review note (2026-12-05):** the `scratch/android_pre_cp02` copy and the `PreCp02Regression*` sources/logs below were **not preserved** and could not be found, so these five results are unverifiable. CP-02.2 keeps its own fail-before/pass-after logs, JUnit XML and pre-fix source snapshot in `docs/evidence/cp02_2/`. Current totals after CP-02.2: **33/33** debug and release unit tests, **54/54** instrumented; see [`ANDROID_CP02_2_REMEDIATION_REPORT.md`](ANDROID_CP02_2_REMEDIATION_REPORT.md).

Ran equivalent assertions against an unmodified snapshot of the pre-CP-02 `android/` tree stored outside the repository (`scratch/android_pre_cp02`):

1. `.\gradlew.bat testReleaseUnitTest --tests "org.bluecarbon.mrv.PreCp02RegressionUnitTest" --offline` -> **exit `1`** (`2 tests completed, 2 failed`):
   - `f11_calculateSampleSize_bounds12MpAnd48MpSensors` FAILED (`calculateSampleSize(4000, 3000, 1920)` returned `1` instead of `2`; `(8000, 6000, 1920)` returned `2` instead of `4`).
   - `f13_releaseBuildConfig_usesHttpsPublicEndpoint` FAILED (`BuildConfig.BASE_URL` was `"http://10.0.2.2:4000/"`).
2. `.\gradlew.bat connectedDebugAndroidTest "-Pandroid.testInstrumentationRunnerArguments.class=org.bluecarbon.mrv.PreCp02RegressionInstrumentedTest" --offline` on `Medium_Phone_API_36.1` -> **exit `1`** (`3 tests run, 3 failed`):
   - `f10_workerB_doesNotSyncWorkerARecordsAfterLogout` FAILED (`expected: 3` requests, `but was: 6` — Worker B uploaded Worker A's queued record and evidence).
   - `f12_zeroGpsAccuracy_isRejectedAndTamperedBytesRefused` FAILED (pre-fix `EvidenceRepository.attachEvidence` accepted `accuracyMeters = 0f` without throwing `IllegalArgumentException`).
   - `f08_lostSubmitResponseThen409_marksSynced` FAILED (`expected: SYNCED`, `but was: SYNC_FAILED`).

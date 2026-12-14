# Android Emulator Verification & Build Results

**Date:** 2026-12-04  
**AVD:** `Medium_Phone_API_36.1` (Android 16 / API 36, `x86_64`, `-camera-back virtualscene`, `hw.gps=yes`, `-gpu swiftshader_indirect`)  
**Java Toolchain:** OpenJDK `21.0.9` (`JAVA_HOME = C:\Program Files\Android\Android Studio\jbr`)  

---

## 1. Gradle Build & Unit Test Runs (After the Independent-Review Fixes F-01 to F-04)

The independent review (`E:\Projects\blue-carbon-registry-mrv-v3_reviews\ANDROID_TASK_1\`) found that the earlier 9/9 instrumented suite used mock responses that did not match the backend and never exercised 401, 409, a lost response or a project refresh with local data. The results below are from the re-run after the fixes, with the sync tests rewritten to use real backend response shapes and new regression tests added. Gradle was run with `--offline`.

Note: `kspDebugKotlin` and `kspReleaseKotlin` share `android/app/schemas/` for Room schema export (`room.schemaLocation`); debug and release Gradle builds must run sequentially so parallel KSP tasks do not race on writing `2.json`.

| Check | Command | Exit Code | Result |
|---|---|---|---|
| **Debug Build + Unit Tests** | `.\gradlew.bat testDebugUnitTest assembleDebug --console=plain` | `0` | **BUILD SUCCESSFUL** — `21 / 21` passing (`0` failed, `0` skipped) |
| **Release Build + LintVital + Unit Tests** | `.\gradlew.bat testReleaseUnitTest assembleRelease --console=plain` | `0` | **BUILD SUCCESSFUL** — `21 / 21` passing (`0` failed, `0` skipped); produced unsigned `app-release-unsigned.apk` (`minifyEnabled false`); `lintVitalRelease` clean; regenerated Room `2.json` unchanged (SHA-256 `bdd28fb4…0fa5`) |
| **Android Instrumented Tests (Emulator)** | `.\gradlew.bat connectedDebugAndroidTest --console=plain` | `0` | **BUILD SUCCESSFUL** — `20 / 20` passing (`0` failed, `0` skipped) on `Medium_Phone_API_36.1(AVD) - 16` |
| **F-01 Regression Tests Against Pre-Fix Code** | `connectedDebugAndroidTest` filtered to `LocalDataPreservationInstrumentedTest`, run in a scratch copy of the original code | `1` (expected) | All `3` tests **fail** on their assertions (records and evidence gone after refresh; duplicate record insert silently replaced the row), confirming the tests detect the defect |
| **Live Cold Launch & UI Inspection** *(pre-remediation run; not repeated)* | `adb install -r ...app-debug.apk` + `am start -W` + `uiautomator dump` | `0` | `Status: ok`, `LaunchState: COLD`, `TotalTime: 5359` ms; Compose `LoginScreen` rendered cleanly; `SyncWorker` initialized (`Worker result SUCCESS`); zero crashes or leaked secrets in `logcat` |

### Unit Test Breakdown (`testDebugUnitTest` & `testReleaseUnitTest`)

- `org.bluecarbon.mrv.AuthRepositoryTest`: `5` tests (`0` failures, `0` skipped)
- `org.bluecarbon.mrv.CryptoUtilsTest`: `3` tests (`0` failures, `0` skipped)
- `org.bluecarbon.mrv.ImageEvidenceHelperUnitTest`: `2` tests (`0` failures, `0` skipped)
- `org.bluecarbon.mrv.LocationHelperTest`: `8` tests (`0` failures, `0` skipped) — fresh/mock/inaccurate/stale/unknown-age/missing-accuracy/invalid-coordinate fixes and `fixAgeMillis`
- `org.bluecarbon.mrv.ModelsSerializationTest`: `3` tests (`0` failures, `0` skipped)

### Instrumented Test Breakdown (`connectedDebugAndroidTest` on `Medium_Phone_API_36.1`)

- `AuthKeystoreInstrumentedTest`:
  - `realAndroidKeystore_encryptsTokenOnDisk_purgesLegacyFallback_andClearsOnLogout` (`0.128s`) — PASS
  - `corruptedCiphertext_orKeystoreUnavailable_failsClosedWithoutPlaintextFallback` (`0.002s`) — PASS
- `CameraAndEvidenceInstrumentedTest`:
  - `cameraX_initializesPreviewAndEnablesCaptureOnEmulator` (`4.662s`) — PASS
  - `evidenceRepository_enforcesNonEmptyFileAndMaxSizeAndValidGps` (`0.824s`) — PASS
  - `processCapturedJpeg_resizesEmbedsExifGpsAndPassesValidation` (`1.252s`) — PASS
- `LocalDataPreservationInstrumentedTest` *(new, F-01)*:
  - `refreshProjects_fromServer_keepsUnsyncedRecordsAndEvidence` (`0.104s`) — PASS
  - `upsertProjects_addsNewProjectsAndKeepsChildrenOfExistingOnes` (`0.002s`) — PASS
  - `insertRecord_withExistingId_failsInsteadOfReplacingAndDroppingEvidence` (`0.002s`) — PASS
- `RoomMigrationTest`:
  - `migrate1To2_preservesAllExistingRecordsSyncStateRemoteIdsAndEvidence` (`0.083s`) — PASS
- `SyncWorkflowInstrumentedTest` *(rewritten with real backend response shapes: integer IDs, snake_case fields, `{error, details, requestId}` error bodies)*:
  - `happyPath_realBackendShapes_createsUploadsAndSubmits` (`0.132s`) — PASS
  - `transient503DuringEvidenceUpload_retriesWithoutDuplicateCreate` (`0.209s`) — PASS
  - `permanent400ClientError_marksSyncFailedWithoutRetry` (`0.028s`) — PASS
  - `lostUploadResponse_thenDuplicate409_adoptsServerCopyAndSubmits` (`0.158s`) — PASS *(F-02)*
  - `duplicate409_whenSameImageBelongsToAnotherRecord_isRejected` (`0.131s`) — PASS *(F-02)*
  - `attachingSameImageTwice_keepsOneQueueRow` (`0.002s`) — PASS *(F-06)*
  - `concurrentSyncPasses_areSerialized_andUploadOnce` (`0.183s`) — PASS *(F-05)*
  - `expiredSession401_onCreate_preservesQueueAndReportsAuthBlocked` (`0.029s`) — PASS *(F-03)*
  - `expiredSession401_onUpload_keepsEvidencePending_andResumesAfterReLogin` (`0.207s`) — PASS *(F-03)*
  - `expiredSession401_onSubmit_keepsRecordQueued` (`0.108s`) — PASS *(F-03)*
  - `requeueFailed_resetsFailedRecordsAndRejectedEvidence_butNotMissingFiles` (`0.004s`) — PASS *(retry action)*

---

## 2. Diagnostic Note Resolved During Testing

- Initial instrumented execution on API 36 failed in `CameraAndEvidenceInstrumentedTest` (`NoSuchMethodException: android.hardware.input.InputManager.getInstance []`) caused by `espresso-core:3.6.1` invoking a hidden API removed in Android 16 (API 36).
- Upgraded `androidTestImplementation` in `android/app/build.gradle` to `androidx.test.espresso:espresso-core:3.7.0`, `androidx.test:core:1.7.0`, and `androidx.test:runner:1.7.0`, after which all `9/9` instrumented tests passed.

---

## 3. Non-Android Regression Spot-Checks & Remaining Scope

- `node scripts/check-frontend.js` exited `0` (`28 files, 19 modules parsed... contrast audit passed for 23 colour pairs`).
- `node --test backend/tests/db-guard.test.js` exited `0` (`5/5` passing).
- **Emulator vs. Physical Device Boundary:** CameraX and GPS flows are verified on an Android 16 emulator (`virtualscene` camera + mock-injected GPS/EXIF helper tests) and `SyncWorker` HTTP round-trips against `MockWebServer`. Real physical-device camera capture, live backend/PostgreSQL/IPFS sync over cellular/Wi-Fi, release APK signing (`keystore` / `minifyEnabled`), and Task 2 (`POST /api/credits/:id/freeze`) remain outside this Task 1 verification run.

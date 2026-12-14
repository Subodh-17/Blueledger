# Android CP-02.2: Evidence Orientation Fix and Verification Evidence

**Date:** 2026-12-05
**Scope:** Remediation of the CP-02.1 independent review (`REJECT`), see `E:\Projects\logistics_reviews\BLUELEDGER_CP02_1_INDEPENDENT_REVIEW\`
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`, `main` @ `9e98a1a`
**State:** Nothing staged, committed, pushed, signed or deployed. Raw logs and JUnit XML are in `docs/evidence/cp02_2/`.

## 1. What was fixed

| Finding | Sev | Fix | Files |
|---|---|---|---|
| **C-01** EXIF-rotated evidence stretched on API 28+ | P1 | `ImageDecoder.setTargetSize` now takes the **displayed** size: width and height are swapped for EXIF 5/6/7/8 before bounding to 1920 px. The decoded size is compared with the target, and the explicit rotate-then-scale BitmapFactory path is used on a mismatch. *(Re-review R-01: `setTargetSize` always returns the requested size, so this check can't detect a decoder that ignores EXIF orientation. Correct orientation on the decoder path rests on platform behaviour, verified on API 36 only.)* The output carries `Orientation = NORMAL`. The BitmapFactory path now also handles TRANSPOSE, TRANSVERSE and FLIP_VERTICAL correctly (TRANSPOSE and TRANSVERSE were previously left unrotated). | `util/ImageEvidenceHelper.kt` |
| **C-07** Truncated JPEG accepted as evidence | P3 | New `hasCompleteJpegStructure`: walks the marker segments from SOI to EOI, skipping APP segments by their length so an EXIF thumbnail's EOI isn't mistaken for the end of the image, and scans the entropy data for the end of each scan. Bytes after EOI (vendor trailers) are allowed. Applied to the capture source, the processed output and `EvidenceRepository.attachEvidence`. `ImageDecoder` partial images are refused. | `util/ImageEvidenceHelper.kt`, `data/repository/EvidenceRepository.kt` |
| **C-04** 409 recovery failed open on missing `submitted_by`/`client_ref` | P3 | `matchesOwnerAndClientRef` now requires both fields to be present and equal. The create-409 list lookup uses the same check. The backend returns both fields on create, list, get and submit (`RETURNING *`, `SELECT r.*`, `SELECT * FROM monitoring_records`). | `sync/SyncWorker.kt` |
| **C-05** "Retry" requeued integrity rejections and erased the reason | P3 | Requeue excludes `INVALID_LOCAL_HASH`, `INVALID_GPS_METADATA`, `INTEGRITY_MISMATCH`, `MISSING_SERVER_SHA256`, `SERVER_HASH_MISMATCH` and `INVALID_SERVER_METADATA`. Those rows keep their reason, and the record fails again rather than being submitted without the photo. KDoc corrected. | `data/db/Daos.kt` |
| **C-08** Production sync wiring untested | P2 | The `doWork` body moved into `SyncWorker.runSessionScopedSync`; `doWork` is now a 5-line adapter. The pinned client builder moved into `SessionPinnedApiFactory`, which `BlueCarbonApp.createSessionPinnedApiService` delegates to. The tests now call these production functions, and the isolation tests' private copy of the builder was removed. | `sync/SyncWorker.kt`, `data/api/SessionPinnedApiFactory.kt` (new), `BlueCarbonApp.kt` |
| **C-10** Inaccurate comments and docs on `login`/`logoutAndRevoke` | P3 | Comments now describe the actual order. `login` bumps the epoch but does not call `onSessionInvalidated`; `logoutAndRevoke` revokes on the server, then clears locally. The CP-02 shared-device report is corrected. | `data/repository/AuthRepository.kt`, `ANDROID_CP02_SHARED_DEVICE_SECURITY_REPORT.md` |
| **C-03** Pre-v3 ownerless rows stranded silently | P2 | **Recovery count and notice (user decision, 2026-12-05).** The rows stay quarantined: never listed, synced or attributed to whoever signs in. The app now counts unsynced ownerless records (`syncStatus != 'SYNCED'`) and photos (`!= 'UPLOADED'`) and shows "Recovery needed: N unsynced records and M photos from before the app update…" on Projects (with a *View sync queue* link) and Sync Queue. The notice tells staff not to uninstall or clear data and to contact an administrator. It shows counts only, never content. No in-app claim or export: the app can't prove who owned those rows, so recovery stays an administrator task. | `data/db/Daos.kt`, `data/repository/RecordRepository.kt`, `ui/screens/LegacyRecoveryNotice.kt` (new), `ui/screens/SyncStatusScreen.kt`, `ui/screens/ProjectListScreen.kt`, `ui/MainActivity.kt` |
| **New, found by the C-08 wiring test:** session-expiry notice was erased | P3 | `getToken()` and `getActiveSession()` set `securityNotice` to the store's last error, usually `null`, on every call. That erased "Your session has expired… queued records are kept" as soon as anything read the session. They now set the notice only when the store actually reports an error. | `data/repository/AuthRepository.kt` |

## 2. Fail-before / pass-after evidence (kept in `docs/evidence/cp02_2/`)

| Check | Before the fix | After the fix |
|---|---|---|
| `ImageOrientationInstrumentedTest` (ImageDecoder path) | `red_before_fix_orientation_junit.xml`: **8 run, 5 failed**. ROTATE_90, ROTATE_270, TRANSPOSE and TRANSVERSE each came out `(1920, 1440)`, expected `(1440, 1920)`. A truncated JPEG was accepted. NORMAL, ROTATE_180 and the vendor-trailer case passed. | `green_after_fix_orientation_junit.xml`: **14/14 pass**, including 6 new tests on the forced BitmapFactory path. |
| `SyncWorkflowInstrumentedTest`: 3 new tests (C-04, C-05), run against the pre-CP-02.2 source snapshot (`pre_cp02_2_android_src_main.zip`) | `red_before_fix_identity_requeue_junit.xml`: **3 run, 3 failed**. A SUBMITTED record with no identity fields was marked `SYNCED`. A create-409 list entry without `submitted_by` was adopted (`remoteId = 121`). Tampered evidence was requeued as `PENDING_UPLOAD`. | Pass in the full run. |
| `SyncWorkerProductionWiringInstrumentedTest` (4 new tests) | First full run (`connected_full_run1_notice_defect.log`): **1 failed**. After a 401, `securityNotice` was `null` instead of "…session has expired…", which exposed the notice defect above. | Pass in the full run. |

The orientation tests use a 4000×3000 image with four coloured quadrants and check:
- the output size;
- the aspect ratio, within 1 %;
- the colour of each quadrant;
- that no rotation tag remains.

That is a much stronger check than the old "each side ≤ 1920". The new `SyncWorkerProductionWiringInstrumentedTest` covers:
- the owner snapshot and token pinning through the production factory;
- 401 → `expireSession` for that epoch, plus cancellation of queued unique work in a test WorkManager;
- no session → no requests;
- logout during an in-flight create, which cancels the running pass and queued work and leaves the record `SYNC_PENDING` with no `remoteId`.

## 3. Final verification (after all CP-02.2 edits, OpenJDK 21 from the Android Studio JBR, `--offline`)

| Suite | Result |
|---|---|
| `testDebugUnitTest` | **35/35** (was 29; +4 `ImageEvidenceHelperUnitTest`: structural-JPEG acceptance, every truncation prefix, header-only/no-scan, dimension swap; +2 `LegacyRecoverySummaryUnitTest`) |
| `testReleaseUnitTest` | **35/35** |
| `assembleRelease` (R8 minify + shrink) | BUILD SUCCESSFUL (unsigned) |
| `connectedDebugAndroidTest`, `Medium_Phone_API_36.1` (API 36) | **58/58** (was 33): AuthKeystore 2, CameraAndEvidence 3, CameraPermissionDenied 1, **ImageOrientation 14**, **LegacyRecoveryNotice 4**, LocalDataPreservation 3, RoomMigration 2 (now also asserts the recovery count after a real v1→v3 migration: 2 records, 1 photo), SharedDeviceIsolation 4, **SyncWorkerProductionWiring 4**, SyncWorkflow 21 (+3). Archived as `connected_full_after_c03_junit.xml`. |

The emulator held no app packages before or after the run. The project's debug app is installed only by the test run and is removed afterwards.

## 4. Still open (not changed by CP-02.2)

- **C-03 follow-through (administrator side):** the app now announces held legacy data, but recovering it still means an administrator extracting the app's database from the device. No documented procedure exists yet.
- **The original five pre-CP-02 reproduction checks:** their sources and logs weren't kept and can't be re-created exactly, because the pre-CP-02 tree was never committed. CP-02.2 keeps its own fail-before evidence instead (§2).
- **C-02 (backend proposal, needs separate approval):** enforce GPS coordinates, accuracy and capture age on the server, and compare the client `sha256`.
- **C-09 (release gate):** signing, a smoke test of the minified APK, live endpoint verification (Task 6) and physical devices.
- **Remaining P3 items:**
  - C-06: orphaned processed files after process death.
  - C-11: unscoped DAO methods still public.
  - C-12: `REJECTED`/`NEEDS_REVISION` after a lost submit.
  - C-13: only the first page is searched on a create conflict.
  - C-14: private-range hosts not blocked for release.
  - C-15: the server stores bytes before the echo check.
- **Physical devices:** the forced-fallback tests cover the explicit rotation logic. The decoder path relies on platform EXIF handling, which has been verified on API 36 only. Real sensor EXIF still needs a physical-device pass.

## 5. Re-review outcome (2026-12-05)

The CP-02.2 re-review (`E:\Projects\logistics_reviews\BLUELEDGER_CP02_2_INDEPENDENT_REVIEW\`) accepted **Android Task 1: `PASS WITH LIMITATIONS`**. The app is **not release-ready**.
- The re-review ran in the implementing session, so it isn't fully independent.
- It reproduced the results in §3 and re-executed the missing fail-before checks.
- New findings R-01 to R-09 are listed in `CP02_2_FINDINGS.md` and tracked in [`NEXT_TASK.md`](NEXT_TASK.md).

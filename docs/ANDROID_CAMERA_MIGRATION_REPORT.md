# Android CameraX Evidence Capture & Room Migration Report

**Date:** 2026-12-04  
**Scope:** Task 1 (`android/`) — Real CameraX Capture, EXIF + GPS Metadata Verification, and Non-Destructive Room Schema Migration (`1 -> 2`)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  

---

## 1. CameraX Capture & Image Processing Implementation

Replaced synthetic/placeholder PNG evidence generation in `android/app/src/main/java/org/bluecarbon/mrv/ui/screens/EvidenceCaptureScreen.kt` with real CameraX capture and GPS/EXIF pipeline:

1. **Runtime Permissions & Hardware Availability:**
   - Requests `Manifest.permission.CAMERA` and `Manifest.permission.ACCESS_FINE_LOCATION` via `ActivityResultContracts.RequestMultiplePermissions`.
   - Displays explicit `"Permissions Required"` / `"Grant Camera & Location Permissions"` remediation UI when either permission is denied (coordinates and photos are never fabricated).
   - Binds CameraX `Preview` and `ImageCapture` (`CAPTURE_MODE_MINIMIZE_LATENCY`) via `ProcessCameraProvider.getInstance(...)`, preferring `CameraSelector.DEFAULT_BACK_CAMERA` and falling back to `DEFAULT_FRONT_CAMERA`, or surfacing `"Camera Hardware Unavailable"` if no camera exists or initialization fails.

2. **Verified GPS Acquisition:**
   - `acquireVerifiedGps(...)` queries `FusedLocationProviderClient.getCurrentLocation(CurrentLocationRequest)` with `PRIORITY_HIGH_ACCURACY`, `setMaxUpdateAgeMillis(30 s)` and `setDurationMillis(30 s)`, with fallback to `lastLocation`.
   - Rejects null fixes, mock locations, fixes older than 30 s (age from `elapsedRealtimeNanos`; unknown age rejected), fixes without reported accuracy (`hasAccuracy()`) or with accuracy over 15 m, and invalid coordinates (`!reading.isAcceptable`). The `lastLocation` fallback passes the same checks. *(Freshness and `hasAccuracy()` were added on 2026-12-04 to fix independent-review findings F-04 and F-09.)*

3. **Compression, JPEG Validation & EXIF Metadata (`android/app/src/main/java/org/bluecarbon/mrv/util/ImageEvidenceHelper.kt`):**
   - `processCapturedJpeg(sourceFile, targetFile, gpsReading, capturedAtMillis)`:
     - Decodes with power-of-two `inSampleSize` (`calculateSampleSize`) and applies source EXIF orientation (`applyExifOrientation`).
     - Scales longest edge to `MAX_DIMENSION_PX = 1920`.
     - Compresses JPEG iteratively from quality `85` down to `55` to stay within `MAX_IMAGE_BYTES = 5 * 1024 * 1024` (5 MB).
     - Verifies valid `FF D8 FF` JPEG magic bytes (`hasValidJpegSignature`).
     - Writes `ExifInterface.TAG_DATETIME_ORIGINAL` and GPS coordinates (`setGpsInfo`) from the verified `GpsReading`.
     - Returns `ProcessedImageResult(file, width, height, sizeBytes, sha256)`.

4. **Capture Review & Storage Hygiene:**
   - Renders a `"Confirm Captured Evidence"` preview card with **Retake** (deletes unconfirmed file) and **Confirm & Attach** actions, plus `DisposableEffect` cleanup of unconfirmed temp files.
   - `EvidenceRepository.attachEvidence(...)` enforces existing non-empty files `<= MAX_IMAGE_BYTES`, valid WGS84 latitude/longitude bounds, SHA-256 digest computation (`CryptoUtils.sha256`), and extension-matched MIME types (`image/jpeg`, `image/png`, `image/webp`).

---

## 2. Room Schema Migration (`version = 1` to `version = 2`)

1. **Entities (`Entities.kt`):**
   - Updated `LocalRecord` to persist dedicated fields previously overloaded or omitted:
     - `activityType: String = "MONITORING_SURVEY"`
     - `latitude: Double? = null`
     - `longitude: Double? = null`
     - `accuracyMeters: Float? = null`

2. **Database & Migration (`AppDatabase.kt` & `build.gradle`):**
   - Bumped `@Database(..., version = 2, exportSchema = true)` and configured KSP `room.schemaLocation` (`android/app/schemas/org.bluecarbon.mrv.data.db.AppDatabase/2.json`) and `androidTest.assets.srcDirs`.
   - Removed `.fallbackToDestructiveMigration()` and registered `MIGRATION_1_2`:
     - `ALTER TABLE local_records ADD COLUMN activityType TEXT NOT NULL DEFAULT 'MONITORING_SURVEY'`
     - `ALTER TABLE local_records ADD COLUMN latitude REAL`
     - `ALTER TABLE local_records ADD COLUMN longitude REAL`
     - `ALTER TABLE local_records ADD COLUMN accuracyMeters REAL`

3. **DAO & Sync Alignment (`Daos.kt`, `RecordRepository.kt`, `RecordCreateScreen.kt`, `SyncWorker.kt`):**
   - Added `RecordDao.updateLocationIfMissing(...)` to backfill missing record coordinates from confirmed plot evidence without overwriting manually entered coordinates.
   - Added `activityType` selector dropdown in `RecordCreateScreen.kt`.
   - Updated `SyncWorker.syncPending(db, api, gson)` to map `record.activityType`, `record.latitude ?: firstEvidence?.latitude`, `record.longitude ?: firstEvidence?.longitude`, and `clientRef = "andr_${record.localId.replace("-", "")}"`.

---

## 3. Verification Summary

- **Unit tests (`ImageEvidenceHelperUnitTest`):** `2/2` passing (`testDebugUnitTest` & `testReleaseUnitTest`).
- **Emulator migration test (`RoomMigrationTest`):** `1/1` passing on `Medium_Phone_API_36.1(AVD) - 16` — creates v1 SQLite database with `LOCAL_DRAFT`, `SYNCING` (`remote-77`), `SYNCED` (`remote-99`), nullable GPS, and linked `local_evidence_queue` rows, applies `MIGRATION_1_2`, and verifies all rows, sync statuses, remote IDs, and new v2 inserts remain intact.
- **Emulator CameraX & Evidence tests (`CameraAndEvidenceInstrumentedTest`):** `3/3` passing on `Medium_Phone_API_36.1(AVD) - 16` (virtualscene camera), verifying `2400x1600 -> 1920x1280` scaling, EXIF GPS & `TAG_DATETIME_ORIGINAL` round-trip, `> 5 MB` and invalid GPS rejection, and live CameraX initialization enabling `"Capture Geotagged Photo"`.
- **Emulator Sync workflow tests (`SyncWorkflowInstrumentedTest`):** `3/3` passing with `MockWebServer` covering happy path (`SYNCED`/`UPLOADED`), transient HTTP `503` retry recovery without duplicate record creation, and permanent HTTP `400` (`SYNC_FAILED`).
- **Limitation:** CameraX and GPS were exercised on the Android emulator (`Medium_Phone_API_36.1`, `virtualscene` camera); real-hardware camera ISP, low-light autofocus, and outdoor satellite GPS behavior remain to be tested on a physical Android device.

# Android CP-02 Evidence Hash & GPS Metadata Integrity Report (`F-12`, `E12`)

**Date:** 2026-12-04  
**Scope:** Task CP-02 (`android/`) — Findings F-12 (`P1` — SHA-256 & GPS Metadata Integrity) & E12 (`P2` — Real CameraX Capture Regression Tests) + F-15 (`Open Settings`) & F-16 (`Temp/Error File Cleanup`)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  

---

## 1. Backend Contract Verification (Read-Only Inspection)

Inspected `backend/src/services/evidence.js`, `backend/src/services/storage.js`, `backend/src/services/records.js`, and `backend/src/routes/index.js`:

| Field / Behavior | `POST /api/records` (`records.js`) | `POST /api/evidence` (`evidence.js` + `storage.js`) |
|---|---|---|
| **Image SHA-256 calculation** | Computed downstream in record `evidenceRoot` | Server independently computes `sha256Hex(file.buffer)` in `storage.validate()` and stores/returns `evidence.sha256` |
| **Client-supplied `sha256` field** | N/A | Multipart field `@Part("sha256")` sent by Android is **currently ignored** by `evidence.add()` (`evidence.js:21-36`) |
| **GPS latitude & longitude** | Accepted (`min/max` WGS84 bounds), persisted & returned | Accepted (`latitude`, `longitude`), persisted & returned (plus server EXIF inspection into `file_metadata`) |
| **GPS horizontal accuracy** | `locationAccuracyM` **accepted, persisted** (`location_accuracy_m`), & returned | `accuracyMeters` sent by Android is **currently ignored**, not persisted, and not returned on `evidence` rows |
| **Duplicate file handling** | `clientRef` returns existing row (`201`) | Same `sha256` within `project_id` throws `HTTP 409` |

---

## 2. Client-Side Integrity Enforcement Implemented (`android/`)

Without altering backend code, Android enforces end-to-end byte and metadata integrity:

1. **Capture, Compression, EXIF & Final Hash Order (`ImageEvidenceHelper.kt`):**
   - Scaling, compression, JPEG magic-byte verification (`FF D8 FF`), EXIF `TAG_DATETIME_ORIGINAL`, `TAG_OFFSET_TIME_ORIGINAL`, and EXIF GPS tags are written **before** computing `CryptoUtils.sha256(targetFile)`.
   - If compression, signature check, or `writeExifMetadata()` throws, incomplete `targetFile` is deleted before returning (`F-16`).

2. **Strict Attachment Validation (`EvidenceRepository.kt`):**
   - Rejects missing/empty files, files exceeding `MAX_IMAGE_BYTES` (5 MB), invalid JPEG headers (`hasValidJpegSignature`), non-64-hex SHA-256 values, out-of-range/non-finite WGS84 coordinates, and missing/zero/excessive GPS accuracy (`accuracyMeters` must be finite, `> 0f`, and `<= LocationHelper.MAX_ACCURACY_M = 15.0f`).
   - Enforces parent record ownership (`recordDao.getRecordByIdForOwner`) and deduplicates repeated confirm calls on the same record/SHA.

3. **Pre-Upload Byte Re-Verification & Post-Upload Server Echo Validation (`SyncWorker.kt`):**
   - Prior to every `POST /api/evidence` upload:
     - Re-validates stored GPS latitude/longitude/accuracy (`hasValidEvidenceGps`); invalid/zero metadata is marked `REJECTED` (`INVALID_GPS_METADATA`) and `SYNC_FAILED` instead of silently omitting accuracy or coordinates.
     - Validates local `ev.sha256` hex syntax and recomputes `actualDiskSha = CryptoUtils.sha256(file)` on the exact bytes about to stream. If the image file on disk changed after hashing, upload is **refused** (`0` network calls), marked `REJECTED` (`INTEGRITY_MISMATCH`), and record marked `SYNC_FAILED`.
   - Upon `POST /api/evidence` HTTP `201`:
     - Requires non-blank `evidence.id`, non-blank `evidence.sha256` **matching** `actualDiskSha` (case-insensitive), and consistent `recordId` when present; otherwise refuses completion (`MISSING_SERVER_SHA256` / `SERVER_HASH_MISMATCH` / `INVALID_SERVER_METADATA`) and marks `SYNC_FAILED`.
   - Across `409` duplicate recovery (`findUploadedCopy`), matches exact `recordId == remoteRecordId` and `sha256.equals(actualDiskSha, ignoreCase = true)`.

4. **Real CameraX Capture UI & Permissions (`EvidenceCaptureScreen.kt`):**
   - Cancelling mid-capture cleans up both `rawTemp` (`cacheDir`) and unattached `finalFile` inside `withContext(NonCancellable)`.
   - Sweep on launch deletes orphan `raw_capture_*.jpg` files left by prior crashes.
   - Permanently denied permissions UI (`Permissions Required`) now includes an `"Open Settings"` button (`ACTION_APPLICATION_DETAILS_SETTINGS`, addressing `F-15`).

---

## 3. Separate Backend Change Proposal (Required for Full Server-Side Enforcement)

Because this sprint strictly prohibited unapproved backend edits, the following minimal backend contract changes are proposed for separate review & approval:

1. **Verify Client `sha256` on Upload (`backend/src/services/evidence.js` & `backend/src/routes/index.js`):**
   - Validate optional/required `body.sha256` (`^[0-9a-f]{64}$` case-insensitive) in `evidence.add()`.
   - After `storage.validate(file.buffer, ...)`, if client `body.sha256` does not equal `v2.sha256`, reject immediately with `HttpError(400, "Uploaded file digest does not match declared client sha256")` (before storing or pinning).
   - Add audit detail noting client/server digest match.

2. **Persist Evidence GPS Accuracy (`database/migrations/012_evidence_accuracy.sql`, `backend/src/services/evidence.js`, `backend/src/services/records.js`):**
   - Add nullable column `location_accuracy_m NUMERIC(8,2)` to `evidence`.
   - Parse `v.num(body, "accuracyMeters", { optional: true, min: 0.01, max: 100000 })` in `evidence.add()`, persist into `evidence.location_accuracy_m`, include `e.location_accuracy_m` in `evidence.js` `COLS` and `records.js` `get()` select list, and optionally cross-check `location_accuracy_m <= 15` in `records.runChecks()` advisory checks.

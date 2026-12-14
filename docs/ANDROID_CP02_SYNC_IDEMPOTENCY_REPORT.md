# Android CP-02 Sync & Submit Idempotency Report (`F-08`)

**Date:** 2026-12-04  
**Scope:** Task CP-02 (`android/`) — Finding F-08 (`P1` — Idempotent Record Creation & Submission Recovery)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  

---

## 1. Root Defect Addressed

Prior to CP-02:
- `POST /api/records` supported `clientRef`-based idempotency on the backend (`backend/src/services/records.js:71-74`), returning HTTP `201` with the existing record when retried after a lost create response.
- However, `POST /api/records/:id/submit` (`records.js:130`) returns **HTTP `409 Conflict`** if the record is no longer `DRAFT` / `NEEDS_REVISION` (for instance, `"Record is SUBMITTED; only DRAFT or NEEDS_REVISION records can be submitted"`).
- When `submitRecord(remoteRecordId)` succeeded on the server and the HTTP `200` response dropped on cellular/field networks, the Android client stayed in `SYNCING`. On retry, `SyncWorker` sent `POST /api/records/:id/submit` again, received HTTP `409`, treated `409` as a permanent client error (`isPermanentClientError`), and marked the successfully submitted record `SYNC_FAILED`.

---

## 2. Idempotency & Conflict Resolution Design Implemented

1. **Persisted Idempotency Reference (`Entities.kt`, `AppDatabase.kt`, `RecordRepository.kt`, `SyncWorker.kt`):**
   - `LocalRecord.clientRef` (`"andr_<uuid-no-dashes>"`) is generated at draft creation, persisted in Room (`v3`, and backfilled for migrated `v1`/`v2` rows via `MIGRATION_2_3`), so it remains immutable across retries, reboots, and process death.

2. **Verified `submitRecord` `409` Recovery (`MrvApiService.kt`, `Models.kt`, `SyncWorker.kt`):**
   - Added `GET api/records/{id}` (`MrvApiService.getRecord`) and added `submittedBy` (`submitted_by`), `clientRef` (`client_ref`), and `locationAccuracyM` (`location_accuracy_m`) to `RecordDto`.
   - When `submitRecord(remoteRecordId)` receives `409`:
     - Calls `verifySubmitConflict(api, remoteRecordId, ownerUserId, stableClientRef, sessionCheck)` via `GET /api/records/{id}`.
     - **Verified Submitted (`SYNCED`):** Only when the server record matches `ownerUserId` (`submittedBy` null or equal), matches `stableClientRef` (`clientRef` null or equal), **and** has server status in `{"SUBMITTED", "UNDER_REVIEW", "VERIFIED"}`.
     - **Unrelated or Rejected Conflict (`SYNC_FAILED`, evidence preserved):** If `submittedBy` or `clientRef` belongs to a different record/user, or if the server status is still `"DRAFT"` / `"NEEDS_REVISION"` / `"REJECTED"` (for example, `409` due to inactive project or missing review state), the record is marked `SYNC_FAILED` and is **never** falsely promoted to `SYNCED`. Local evidence rows stay preserved for user inspection/retry.
     - **Transient Verification Failure (`Result.retry()`):** `5xx` or network timeout while calling `GET /api/records/{id}` keeps `SYNCING` and `UPLOADED` evidence untouched for retry.
     - **Session Expiry (`401`):** Halts pass as `authBlocked` keeping `SYNCING` and `UPLOADED` evidence untouched until sign-in resumes.

3. **Record Creation Conflict Lookup & Concurrency Serialization:**
   - Added `GET api/records?projectId=&mine=1` (`MrvApiService.listRecords` + `RecordListResponse`) for `resolveCreateConflict` if `POST /api/records` encounters `409`, adopting `remoteId` **only** on exact `(clientRef, ownerUserId)` match.
   - Verified `CreateRecordRequest` and `submitRecord` responses match `matchesOwnerAndClientRef`.
   - Process-wide `syncMutex` + `SyncManager` unique work names + session-epoch pinning serialize concurrent sync passes and prevent duplicate submission.

---

## 3. Verification Coverage (`SyncWorkflowInstrumentedTest`)

Verified all required F-08 scenarios on `Medium_Phone_API_36.1` against real backend-shaped `MockWebServer` fixtures:
- `lostCreateResponse_retriesSameClientRefAndCompletes`
- `lostSubmitResponse_then409WithVerifiedSubmittedRecord_marksSynced`
- `submit409_unrelatedConflictOrStillDraftOrWrongClientRef_marksSyncFailedAndPreservesEvidence`
- `submit409_lookup5xxRetriesAnd401BlocksAuthWithoutLosingEvidence`
- `concurrentSyncPasses_areSerialized_andUploadOnce`
- Reproducibility check against pre-CP02 code copy (`PreCp02RegressionInstrumentedTest.f08_lostSubmitResponseThen409_marksSynced`) confirmed the pre-fix client marked lost submit recovery `SYNC_FAILED` (`exit 1`), while the fixed client marks it `SYNCED`.

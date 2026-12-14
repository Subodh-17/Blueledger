# Android CP-02 Shared-Device Security & Local-Data Isolation Report (`F-10`)

**Date:** 2026-12-04  
**Scope:** Task CP-02 (`android/`) — Finding F-10 (`P1` — Shared-Device Logout, Local Data Isolation & Race Safety)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  
**Status:** Implemented and verified on Android 16 (`Medium_Phone_API_36.1`) emulator; awaiting fresh independent Claude review.

---

## 1. Root Defect Addressed

Prior to CP-02:
- `LocalRecord`, `LocalEvidence`, `RecordDao`, and `SyncWorker` stored and queried offline monitoring records globally with no owner user identity.
- Logging out in `AuthRepository.logoutAndRevoke()` cleared only Keystore credentials (`store.clear()`), leaving queued Room rows, JPEG files, and WorkManager scheduled tasks active.
- On shared field devices, logging in as Worker B caused `SyncWorker` to upload Worker A's pending records under Worker B's JWT (attributing Worker A's work to Worker B on `POST /api/records` where `submitted_by = actor.id`), or fail with HTTP 403 (`SYNC_FAILED`).
- Even with session checks inside `SyncWorker`, dynamic `AuthInterceptor { currentTokenProvider() }` could read a newly logged-in Worker B's token between request setup and HTTP dispatch during concurrent logout + login races.

---

## 2. Explicit Handover & Isolation Policy Implemented

1. **Immutable Authenticated Owner Identifier (`Entities.kt`, `AppDatabase.kt`, `Daos.kt`):**
   - Bumped `AppDatabase` from `version = 2` to `version = 3` (`MIGRATION_2_3`, exported schema `3.json`, `2.json` preserved).
   - Added `ownerUserId` (`NOT NULL DEFAULT ''`, indexed) and deterministic `clientRef` (`NOT NULL DEFAULT ''`, backfilled to `'andr_' || replace(localId, '-', '')`) to `local_records`.
   - Added `ownerUserId` (`NOT NULL DEFAULT ''`, indexed) to `local_evidence_queue`.
   - Added `user_projects` (`UserProjectCrossRef(userId, projectId, cachedAt)` with FK `ON DELETE CASCADE` on `local_projects`) so project list refreshes replace only the signed-in user's project assignments without ever deleting parent `local_projects` rows (preserving `F-01` protection across all users).
   - **Legacy unowned upgrade quarantine policy:** Any pre-v3 rows migrated without an authenticated owner retain `ownerUserId = ''` and are permanently excluded from `getRecordsForOwner(userId)` and `getPendingRecordsForOwner(userId)` so pre-upgrade unattributed records can never leak to or sync under any user account.

2. **Owner-Scoped Repositories & Storage (`RecordRepository.kt`, `EvidenceRepository.kt`, `ProjectRepository.kt`, `EvidenceCaptureScreen.kt`):**
   - `RecordRepository.createDraft(...)` requires a non-blank `ownerUserId` (throwing `SecurityException` when signed out) and writes `ownerUserId` and `clientRef`.
   - `EvidenceRepository.attachEvidence(...)` verifies parent `LocalRecord` ownership (`recordDao.getRecordByIdForOwner(localRecordId, ownerUserId)`) before storing `LocalEvidence` with matching `ownerUserId`.
   - Captured evidence JPEGs are stored in per-user directories (`files/evidence/user_<ownerUserId>/`).
   - `ProjectListScreen`, `RecordCreateScreen`, `EvidenceCaptureScreen`, and `SyncStatusScreen` all query strictly for `currentUser.id`. When other users have offline records stored locally, `SyncStatusScreen` surfaces only an aggregate protected count (`getOtherUsersProtectedCount`), exposing zero record identifiers, notes, dates, or GPS coordinates.

3. **Atomic Session Epoch, Work Cancellation & Race-Safe Upload Pinning (`AuthRepository.kt`, `SyncManager.kt`, `AuthInterceptor.kt`, `SyncWorker.kt`, `BlueCarbonApp.kt`, `MainActivity.kt`):**
   - `AuthRepository` guards credential state and a monotonic `AtomicLong` `sessionEpoch` under `sessionLock`. Every `login()`, `logout()`, `logoutAndRevoke()`, and `expireSession()` increments `sessionEpoch`; `logout()`, `logoutAndRevoke()` and `expireSession()` also trigger `onSessionInvalidated` (`login()` does not: workers pinned to the old epoch fail their next `sessionCheck`). `logoutAndRevoke()` revokes on the server first (it needs the stored token), then clears locally; `MainActivity` cancels sync before calling it. *(Corrected in CP-02.2.)*
   - On logout/invalidation, `BlueCarbonApp` invokes `SyncManager.cancelAllSync(context)`, cancelling both WorkManager unique chains (`mrv_offline_sync_work` and `mrv_offline_sync_work_immediate`) and cancelling all tracked active coroutine sync `Job`s.
   - `MainActivity` observes `currentUser`: when `currentUser == null`, it immediately pops the Compose backstack (`popUpTo(0) { inclusive = true }`) back to `login` so drafts/capture screens cannot persist across logout.
   - `SyncWorker.doWork()` snapshots `(user.id, epoch)` via `authRepository.getActiveSession()`, creates a session-pinned `MrvApiService` via `BlueCarbonApp.createSessionPinnedApiService(userId, epoch)`, and passes `sessionCheck = { authRepository.isSessionValid(userId, epoch) }`.
   - `AuthInterceptor` evaluates `sessionCheck` both before building the request and immediately before `chain.proceed(...)`: if logout or user switch occurs mid-pass, it throws `SessionChangedException` (`IOException`) before sending any HTTP request with another user's Bearer token.
   - `SyncWorker.runPass(...)` queries exclusively `recordDao.getPendingRecordsForOwner(ownerUserId)`, asserts `record.ownerUserId == ownerUserId` and `ev.ownerUserId == ownerUserId`, and re-checks `sessionCheck()` before every network step and Room write.

---

## 3. Backend Auth & Revocation Dependencies (Verified Without Backend Modification)

Inspected `backend/src/routes/index.js` and `backend/src/middleware/auth.js`:
- **Per-record ownership on backend:** `records.js` sets `submitted_by = actor.id` on `POST /api/records` and enforces `r.submitted_by === actor.id` on `submit` and `evidence.js` `add` (`FIELD_USER`), matching client `ownerUserId = user.id` enforcement.
- **Limitation 1 — Global session revocation on logout:** `POST /api/auth/logout` increments `users.token_version`, which invalidates *all* active JWTs for that user across all devices simultaneously rather than per-device session tokens.
- **Limitation 2 — Best-effort offline logout & static JWT lifetime:** Offline `logoutAndRevoke()` clears the device Keystore session and stops sync immediately, but cannot notify `/api/auth/logout` without connectivity; an already-issued token remains valid server-side until `jwtExpiresIn` (`8h` default) or a subsequent online revocation/password change.
- **Limitation 3 — Project-wide evidence SHA-256 deduplication:** `backend/src/services/evidence.js:72` enforces `sha256` uniqueness per `project_id` regardless of uploader. Local file-hash isolation is maintained on Android, while uploading an identical byte stream already submitted by another worker on the same project still triggers backend HTTP `409`.

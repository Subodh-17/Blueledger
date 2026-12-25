package org.bluecarbon.mrv.sync

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ListenableWorker
import androidx.work.WorkerParameters
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.bluecarbon.mrv.BlueCarbonApp
import org.bluecarbon.mrv.data.api.CreateRecordRequest
import org.bluecarbon.mrv.data.api.EvidenceDto
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.RecordDto
import org.bluecarbon.mrv.data.api.SessionChangedException
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.util.CryptoUtils
import org.bluecarbon.mrv.util.LocationHelper
import java.io.File

/**
 * Outcome of one owner-scoped sync pass.
 * [authBlocked] = server returned HTTP 401 (token expired/revoked); queued items stay intact.
 * [sessionInvalidated] = local session ended or switched user while syncing; pass aborted cleanly
 * without touching another user's records or transmitting another user's token.
 */
data class SyncOutcome(
    val result: ListenableWorker.Result,
    val authBlocked: Boolean,
    val sessionInvalidated: Boolean = false
)

class SyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val app = applicationContext as BlueCarbonApp
        return runSessionScopedSync(
            authRepository = app.authRepository,
            db = app.database,
            apiForSession = app::createSessionPinnedApiService
        )
    }

    private sealed interface RemoteCopy {
        data class Found(val evidence: EvidenceDto) : RemoteCopy
        data object NotFound : RemoteCopy
        data object AuthBlocked : RemoteCopy
        data object Unavailable : RemoteCopy
    }

    private sealed interface SubmitConflictResolution {
        data object AlreadySubmitted : SubmitConflictResolution
        data class UnrelatedOrRejected(val reason: String) : SubmitConflictResolution
        data object AuthBlocked : SubmitConflictResolution
        data object Unavailable : SubmitConflictResolution
    }

    companion object {
        private const val HTTP_UNAUTHORIZED = 401
        private const val HTTP_CONFLICT = 409
        private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")
        private val SUBMITTED_STATUSES = setOf("SUBMITTED", "UNDER_REVIEW", "VERIFIED")

        /** Periodic and immediate sync run in the same process; serialize passes so rows are never uploaded twice at once. */
        private val syncMutex = Mutex()

        /**
         * 4xx means the server rejected the data itself, except 401 (session expired or revoked: the data is fine),
         * 408 (timeout) and 429 (throttled). 409 is resolved separately for idempotent duplicate recovery.
         */
        internal fun isPermanentClientError(code: Int): Boolean =
            code in 400..499 && code != HTTP_UNAUTHORIZED && code != 408 && code != 429

        /**
         * Body of [doWork]: snapshots the active session (user + epoch), syncs only that user's rows through
         * an API pinned to that session, registers the running coroutine so logout/expiry can cancel it, and
         * expires the session (for that epoch only) when the server answers 401.
         */
        suspend fun runSessionScopedSync(
            authRepository: AuthRepository,
            db: AppDatabase,
            apiForSession: (userId: String, epoch: Long) -> MrvApiService
        ): ListenableWorker.Result {
            val session = authRepository.getActiveSession() ?: return ListenableWorker.Result.success()
            val pinnedApi = apiForSession(session.user.id, session.epoch)

            val currentJob = currentCoroutineContext()[Job]
            SyncManager.registerActiveSyncJob(currentJob)
            return try {
                val outcome = syncPendingDetailed(
                    db = db,
                    api = pinnedApi,
                    ownerUserId = session.user.id,
                    sessionCheck = { authRepository.isSessionValid(session.user.id, session.epoch) }
                )
                if (outcome.authBlocked && !outcome.sessionInvalidated) {
                    authRepository.expireSession(
                        reason = "Your session has expired. Sign in again to resume syncing; queued records are kept on this device.",
                        expectedEpoch = session.epoch
                    )
                }
                outcome.result
            } finally {
                SyncManager.unregisterActiveSyncJob(currentJob)
            }
        }

        suspend fun syncPending(
            db: AppDatabase,
            api: MrvApiService,
            ownerUserId: String,
            gson: Gson = Gson(),
            sessionCheck: () -> Boolean = { true }
        ): ListenableWorker.Result =
            syncPendingDetailed(db, api, ownerUserId, gson, sessionCheck).result

        suspend fun syncPendingDetailed(
            db: AppDatabase,
            api: MrvApiService,
            ownerUserId: String,
            gson: Gson = Gson(),
            sessionCheck: () -> Boolean = { true }
        ): SyncOutcome {
            if (ownerUserId.isBlank() || !sessionCheck()) {
                return sessionInvalidated()
            }
            return syncMutex.withLock {
                if (!sessionCheck()) return@withLock sessionInvalidated()
                try {
                    runPass(db, api, ownerUserId, gson, sessionCheck)
                } catch (_: SessionChangedException) {
                    sessionInvalidated()
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Network failure or lost response: nothing was marked failed, so the next pass resumes safely.
                    SyncOutcome(ListenableWorker.Result.retry(), authBlocked = false)
                }
            }
        }

        private fun authBlocked() = SyncOutcome(ListenableWorker.Result.success(), authBlocked = true)
        private fun sessionInvalidated() = SyncOutcome(ListenableWorker.Result.success(), authBlocked = false, sessionInvalidated = true)

        private suspend fun runPass(
            db: AppDatabase,
            api: MrvApiService,
            ownerUserId: String,
            gson: Gson,
            sessionCheck: () -> Boolean
        ): SyncOutcome {
            val recordDao = db.recordDao()
            val evidenceDao = db.evidenceDao()
            var shouldRetry = false

            val pendingRecords = recordDao.getPendingRecordsForOwner(ownerUserId)
            records@ for (record in pendingRecords) {
                if (!sessionCheck()) return sessionInvalidated()
                // Defensive ownership invariant even beyond DAO filter
                if (record.ownerUserId.isBlank() || record.ownerUserId != ownerUserId) continue@records

                val allEvidence = evidenceDao.getEvidenceListForRecordForOwner(record.localId, ownerUserId)
                val firstEvidence = allEvidence.firstOrNull()
                val stableClientRef = record.clientRef.ifBlank { "andr_${record.localId.replace("-", "")}" }

                // 1. Create the remote record once; stable clientRef + conflict verification ensures idempotency.
                var remoteId = record.remoteId
                if (remoteId.isNullOrBlank()) {
                    val measurementType = object : TypeToken<Map<String, Any>>() {}.type
                    val measurements: Map<String, Any> = gson.fromJson(record.measurementsJson, measurementType) ?: emptyMap()

                    val req = CreateRecordRequest(
                        projectId = record.projectId,
                        activityType = record.activityType.ifBlank { "MONITORING_SURVEY" },
                        activityDate = record.activityDate,
                        areaHa = record.areaHa,
                        latitude = record.latitude ?: firstEvidence?.latitude,
                        longitude = record.longitude ?: firstEvidence?.longitude,
                        locationAccuracyM = record.accuracyMeters ?: firstEvidence?.accuracyMeters,
                        ecosystemType = record.ecosystemType,
                        methodologyVersion = record.methodologyVersion,
                        measurements = measurements,
                        observations = record.notes,
                        clientRef = stableClientRef
                    )

                    if (!sessionCheck()) return sessionInvalidated()
                    val resp = api.createRecord(req)
                    if (!sessionCheck()) return sessionInvalidated()

                    when {
                        resp.isSuccessful && resp.body() != null -> {
                            val remoteRec = resp.body()!!.record
                            if (!matchesOwnerAndClientRef(remoteRec, ownerUserId, stableClientRef)) {
                                recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", null)
                                continue@records
                            }
                            remoteId = remoteRec.id
                            recordDao.updateSyncStatus(record.localId, "SYNCING", remoteId)
                        }
                        resp.code() == HTTP_UNAUTHORIZED -> return authBlocked()
                        resp.code() == HTTP_CONFLICT -> {
                            when (val resolved = resolveCreateConflict(api, record.projectId, ownerUserId, stableClientRef)) {
                                is RemoteCreateLookup.Found -> {
                                    remoteId = resolved.record.id
                                    recordDao.updateSyncStatus(record.localId, "SYNCING", remoteId)
                                }
                                RemoteCreateLookup.AuthBlocked -> return authBlocked()
                                RemoteCreateLookup.NotFound -> {
                                    recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", null)
                                    continue@records
                                }
                                RemoteCreateLookup.Unavailable -> {
                                    shouldRetry = true
                                    continue@records
                                }
                            }
                        }
                        isPermanentClientError(resp.code()) -> {
                            recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", null)
                            continue@records
                        }
                        else -> {
                            shouldRetry = true
                            continue@records
                        }
                    }
                }
                val remoteRecordId: String = remoteId ?: continue@records

                // 2. Upload pending evidence with strict byte-integrity and GPS metadata checks.
                var recordRejected = false
                var recordWaiting = false
                for (ev in allEvidence.filter { it.syncStatus == "PENDING_UPLOAD" }) {
                    if (!sessionCheck()) return sessionInvalidated()
                    if (ev.ownerUserId != ownerUserId) {
                        recordRejected = true
                        continue
                    }

                    val file = File(ev.filePath)
                    if (!file.exists() || file.length() == 0L) {
                        evidenceDao.markUploaded(ev.id, "FILE_MISSING", null, null, null)
                        recordRejected = true
                        continue
                    }

                    if (!SHA256_REGEX.matches(ev.sha256)) {
                        evidenceDao.markUploaded(ev.id, "REJECTED", null, null, "INVALID_LOCAL_HASH")
                        recordRejected = true
                        continue
                    }

                    if (!hasValidEvidenceGps(ev.latitude, ev.longitude, ev.accuracyMeters)) {
                        evidenceDao.markUploaded(ev.id, "REJECTED", null, null, "INVALID_GPS_METADATA")
                        recordRejected = true
                        continue
                    }

                    // Re-hash exact file bytes on disk immediately prior to upload: never transmit tampered bytes.
                    val actualDiskSha = CryptoUtils.sha256(file)
                    if (!actualDiskSha.equals(ev.sha256, ignoreCase = true)) {
                        evidenceDao.markUploaded(ev.id, "REJECTED", null, null, "INTEGRITY_MISMATCH")
                        recordRejected = true
                        continue
                    }

                    val text = "text/plain".toMediaTypeOrNull()
                    val body = MultipartBody.Part.createFormData("file", ev.fileName, file.asRequestBody(ev.mimeType.toMediaTypeOrNull()))

                    if (!sessionCheck()) return sessionInvalidated()
                    val uploadResp = api.uploadEvidence(
                        body,
                        record.projectId.toRequestBody(text),
                        remoteRecordId.toRequestBody(text),
                        ev.kind.toRequestBody(text),
                        ev.captureDate.toRequestBody(text),
                        ev.sha256.toRequestBody(text),
                        ev.latitude.toString().toRequestBody(text),
                        ev.longitude.toString().toRequestBody(text),
                        ev.accuracyMeters.toString().toRequestBody(text)
                    )
                    if (!sessionCheck()) return sessionInvalidated()

                    when {
                        uploadResp.isSuccessful && uploadResp.body() != null -> {
                            val dto = uploadResp.body()!!.evidence
                            val serverShaValid = !dto.sha256.isNullOrBlank() &&
                                dto.sha256.equals(actualDiskSha, ignoreCase = true)
                            val serverRecordValid = dto.recordId == null || dto.recordId == remoteRecordId
                            val serverIdValid = dto.id.isNotBlank()
                            if (!serverIdValid || !serverShaValid || !serverRecordValid) {
                                val reason = when {
                                    dto.sha256.isNullOrBlank() -> "MISSING_SERVER_SHA256"
                                    !dto.sha256.equals(actualDiskSha, ignoreCase = true) -> "SERVER_HASH_MISMATCH"
                                    else -> "INVALID_SERVER_METADATA"
                                }
                                evidenceDao.markUploaded(ev.id, "REJECTED", dto.id.takeIf { it.isNotBlank() }, dto.ipfsCid, reason)
                                recordRejected = true
                            } else {
                                evidenceDao.markUploaded(ev.id, "UPLOADED", dto.id, dto.ipfsCid, dto.scanStatus)
                            }
                        }
                        uploadResp.code() == HTTP_UNAUTHORIZED -> {
                            evidenceDao.markRetry(ev.id, "Session expired (HTTP 401)")
                            return authBlocked()
                        }
                        uploadResp.code() == HTTP_CONFLICT -> {
                            when (val copy = findUploadedCopy(api, remoteRecordId, actualDiskSha, sessionCheck)) {
                                is RemoteCopy.Found -> evidenceDao.markUploaded(
                                    ev.id, "UPLOADED", copy.evidence.id, copy.evidence.ipfsCid, copy.evidence.scanStatus
                                )
                                RemoteCopy.AuthBlocked -> return authBlocked()
                                RemoteCopy.Unavailable -> {
                                    evidenceDao.markRetry(ev.id, "Duplicate check unavailable (HTTP 409)")
                                    recordWaiting = true
                                }
                                RemoteCopy.NotFound -> {
                                    evidenceDao.markUploaded(ev.id, "REJECTED", null, null, "HTTP_409")
                                    recordRejected = true
                                }
                            }
                        }
                        isPermanentClientError(uploadResp.code()) -> {
                            evidenceDao.markUploaded(ev.id, "REJECTED", null, null, "HTTP_${uploadResp.code()}")
                            recordRejected = true
                        }
                        else -> {
                            evidenceDao.markRetry(ev.id, "Upload failed: HTTP ${uploadResp.code()}")
                            recordWaiting = true
                        }
                    }
                }

                if (recordRejected) {
                    recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                    continue@records
                }
                if (recordWaiting) {
                    shouldRetry = true
                    continue@records
                }

                // 3. Submit once every evidence item is uploaded and verified.
                if (allEvidence.isEmpty()) {
                    recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                    continue@records
                }
                if (evidenceDao.getUnsyncedEvidenceCount(record.localId) > 0) {
                    recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                    continue@records
                }

                if (!sessionCheck()) return sessionInvalidated()
                val submitResp = api.submitRecord(remoteRecordId)
                if (!sessionCheck()) return sessionInvalidated()

                when {
                    submitResp.isSuccessful -> {
                        val remoteRec = submitResp.body()?.record
                        if (remoteRec != null && !matchesOwnerAndClientRef(remoteRec, ownerUserId, stableClientRef)) {
                            recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                        } else {
                            recordDao.updateSyncStatus(record.localId, "SYNCED", remoteRecordId)
                        }
                    }
                    submitResp.code() == HTTP_UNAUTHORIZED -> return authBlocked()
                    submitResp.code() == HTTP_CONFLICT -> {
                        when (val resolution = verifySubmitConflict(api, remoteRecordId, ownerUserId, stableClientRef, sessionCheck)) {
                            SubmitConflictResolution.AlreadySubmitted ->
                                recordDao.updateSyncStatus(record.localId, "SYNCED", remoteRecordId)
                            is SubmitConflictResolution.UnrelatedOrRejected ->
                                recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                            SubmitConflictResolution.AuthBlocked -> return authBlocked()
                            SubmitConflictResolution.Unavailable -> shouldRetry = true
                        }
                    }
                    isPermanentClientError(submitResp.code()) ->
                        recordDao.updateSyncStatus(record.localId, "SYNC_FAILED", remoteRecordId)
                    else -> shouldRetry = true
                }
            }

            return SyncOutcome(
                if (shouldRetry) ListenableWorker.Result.retry() else ListenableWorker.Result.success(),
                authBlocked = false
            )
        }

        private fun hasValidEvidenceGps(lat: Double, lon: Double, acc: Float): Boolean =
            lat.isFinite() && lon.isFinite() &&
                lat in -90.0..90.0 && lon in -180.0..180.0 &&
                acc.isFinite() && acc > 0f && acc <= LocationHelper.MAX_ACCURACY_M

        /**
         * Fail-closed identity check for conflict recovery: the server copy must positively name this
         * owner AND this client reference. A response missing either field is never treated as "ours".
         */
        internal fun matchesOwnerAndClientRef(
            remoteRec: RecordDto,
            expectedUserId: String,
            expectedClientRef: String
        ): Boolean =
            expectedUserId.isNotBlank() && expectedClientRef.isNotBlank() &&
                remoteRec.submittedBy == expectedUserId &&
                remoteRec.clientRef == expectedClientRef

        private sealed interface RemoteCreateLookup {
            data class Found(val record: RecordDto) : RemoteCreateLookup
            data object NotFound : RemoteCreateLookup
            data object AuthBlocked : RemoteCreateLookup
            data object Unavailable : RemoteCreateLookup
        }

        private suspend fun resolveCreateConflict(
            api: MrvApiService,
            projectId: String,
            ownerUserId: String,
            expectedClientRef: String
        ): RemoteCreateLookup {
            val resp = api.listRecords(projectId = projectId, mine = "1")
            return when {
                resp.code() == HTTP_UNAUTHORIZED -> RemoteCreateLookup.AuthBlocked
                resp.isSuccessful -> {
                    val match = resp.body()?.records?.firstOrNull {
                        matchesOwnerAndClientRef(it, ownerUserId, expectedClientRef)
                    }
                    if (match != null) RemoteCreateLookup.Found(match) else RemoteCreateLookup.NotFound
                }
                isPermanentClientError(resp.code()) -> RemoteCreateLookup.NotFound
                else -> RemoteCreateLookup.Unavailable
            }
        }

        /** Looks for evidence with this exact SHA-256 already attached to [remoteRecordId] on the server. */
        private suspend fun findUploadedCopy(
            api: MrvApiService,
            remoteRecordId: String,
            sha256: String,
            sessionCheck: () -> Boolean
        ): RemoteCopy {
            if (!sessionCheck()) throw SessionChangedException("Session ended before duplicate lookup.")
            val resp = api.listEvidence(recordId = remoteRecordId, query = sha256)
            if (!sessionCheck()) throw SessionChangedException("Session ended during duplicate lookup.")
            return when {
                resp.code() == HTTP_UNAUTHORIZED -> RemoteCopy.AuthBlocked
                resp.isSuccessful -> resp.body()?.evidence
                    ?.firstOrNull {
                        it.id.isNotBlank() &&
                            it.sha256.equals(sha256, ignoreCase = true) &&
                            it.recordId == remoteRecordId
                    }
                    ?.let { RemoteCopy.Found(it) }
                    ?: RemoteCopy.NotFound
                isPermanentClientError(resp.code()) -> RemoteCopy.NotFound
                else -> RemoteCopy.Unavailable
            }
        }

        /**
         * Verifies on HTTP 409 from POST /api/records/{id}/submit whether this exact record (matching
         * [expectedClientRef] and [ownerUserId]) is already SUBMITTED/UNDER_REVIEW/VERIFIED on the server,
         * distinguishing a lost submit response from an unrelated conflict (e.g. inactive project or wrong record).
         */
        private suspend fun verifySubmitConflict(
            api: MrvApiService,
            remoteRecordId: String,
            ownerUserId: String,
            expectedClientRef: String,
            sessionCheck: () -> Boolean
        ): SubmitConflictResolution {
            if (!sessionCheck()) throw SessionChangedException("Session ended before submit verification.")
            val resp = api.getRecord(remoteRecordId)
            if (!sessionCheck()) throw SessionChangedException("Session ended during submit verification.")
            return when {
                resp.code() == HTTP_UNAUTHORIZED -> SubmitConflictResolution.AuthBlocked
                resp.isSuccessful && resp.body() != null -> {
                    val rec = resp.body()!!.record
                    if (!matchesOwnerAndClientRef(rec, ownerUserId, expectedClientRef)) {
                        SubmitConflictResolution.UnrelatedOrRejected("Remote record does not match local owner/clientRef")
                    } else if (rec.status in SUBMITTED_STATUSES) {
                        SubmitConflictResolution.AlreadySubmitted
                    } else {
                        SubmitConflictResolution.UnrelatedOrRejected("Remote record status is ${rec.status}")
                    }
                }
                isPermanentClientError(resp.code()) ->
                    SubmitConflictResolution.UnrelatedOrRejected("Record lookup failed HTTP ${resp.code()}")
                else -> SubmitConflictResolution.Unavailable
            }
        }
    }
}

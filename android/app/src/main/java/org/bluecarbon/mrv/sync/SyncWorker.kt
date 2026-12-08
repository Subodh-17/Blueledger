package org.bluecarbon.mrv.sync

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.bluecarbon.mrv.BlueCarbonApp
import org.bluecarbon.mrv.data.api.CreateRecordRequest
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalRecord
import java.io.File

internal interface SyncStore {
    suspend fun getPendingRecords(): List<LocalRecord>
    suspend fun updateRecordSyncStatus(localId: String, status: String, remoteId: String?)
    suspend fun getPendingEvidenceForRecord(localRecordId: String): List<LocalEvidence>
    suspend fun getUnsyncedEvidenceCount(localRecordId: String): Int
    suspend fun markEvidenceUploaded(
        id: String,
        status: String,
        remoteId: String?,
        cid: String?,
        scanStatus: String?
    )
    suspend fun markEvidenceRetry(id: String, error: String)
}

private class RoomSyncStore(private val db: AppDatabase) : SyncStore {
    override suspend fun getPendingRecords(): List<LocalRecord> =
        db.recordDao().getPendingRecords()

    override suspend fun updateRecordSyncStatus(localId: String, status: String, remoteId: String?) {
        db.recordDao().updateSyncStatus(localId, status, remoteId)
    }

    override suspend fun getPendingEvidenceForRecord(localRecordId: String): List<LocalEvidence> =
        db.evidenceDao().getPendingEvidence().filter { it.localRecordId == localRecordId }

    override suspend fun getUnsyncedEvidenceCount(localRecordId: String): Int =
        db.evidenceDao().getUnsyncedEvidenceCount(localRecordId)

    override suspend fun markEvidenceUploaded(
        id: String,
        status: String,
        remoteId: String?,
        cid: String?,
        scanStatus: String?
    ) {
        db.evidenceDao().markUploaded(id, status, remoteId, cid, scanStatus)
    }

    override suspend fun markEvidenceRetry(id: String, error: String) {
        db.evidenceDao().markRetry(id, error)
    }
}

internal enum class SyncOutcome {
    SUCCESS,
    RETRY
}

internal object SyncPayloads {
    private val measurementType = object : TypeToken<Map<String, Any>>() {}.type

    fun buildCreateRecordRequest(
        record: LocalRecord,
        evidence: List<LocalEvidence>,
        gson: Gson = Gson()
    ): CreateRecordRequest {
        val measurements: Map<String, Any> = gson.fromJson(record.measurementsJson, measurementType) ?: emptyMap()
        val fallbackEvidence = evidence.firstOrNull()
        val latitude = record.latitude ?: fallbackEvidence?.latitude
        val longitude = record.longitude ?: fallbackEvidence?.longitude
        val accuracyM = record.locationAccuracyM ?: fallbackEvidence?.accuracyMeters

        return CreateRecordRequest(
            projectId = record.projectId,
            activityType = record.activityType.ifBlank { "MONITORING_SURVEY" },
            activityDate = record.activityDate,
            latitude = latitude,
            longitude = longitude,
            locationAccuracyM = accuracyM,
            areaHa = record.areaHa,
            observations = record.notes?.trim()?.ifBlank { null },
            measurements = measurements,
            clientRef = record.localId
        )
    }
}

internal class SyncCoordinator(
    private val store: SyncStore,
    private val api: MrvApiService,
    private val gson: Gson = Gson()
) {
    suspend fun syncPending(): SyncOutcome {
        return try {
            val pendingRecords = store.getPendingRecords()

            for (record in pendingRecords) {
                var remoteId = record.remoteId
                val pendingEvidence = store.getPendingEvidenceForRecord(record.localId)

                // 1. Create remote record idempotently using clientRef = record.localId
                if (remoteId.isNullOrBlank()) {
                    val req = SyncPayloads.buildCreateRecordRequest(record, pendingEvidence, gson)
                    val resp = api.createRecord(req)
                    if (resp.isSuccessful && resp.body() != null) {
                        remoteId = resp.body()!!.record.id
                        store.updateRecordSyncStatus(record.localId, "SYNCING", remoteId)
                    } else {
                        return SyncOutcome.RETRY
                    }
                }

                // 2. Upload any pending evidence for this record
                for (ev in pendingEvidence) {
                    val file = File(ev.filePath)
                    if (!file.exists()) {
                        store.markEvidenceUploaded(ev.id, "FILE_MISSING", null, null, null)
                        continue
                    }

                    val textPlain = "text/plain".toMediaTypeOrNull()
                    val mediaType = ev.mimeType.toMediaTypeOrNull()
                    val requestFile = file.asRequestBody(mediaType)
                    val body = MultipartBody.Part.createFormData("file", ev.fileName, requestFile)

                    val pId = record.projectId.toRequestBody(textPlain)
                    val rId = remoteId.toRequestBody(textPlain)
                    val kind = ev.kind.toRequestBody(textPlain)
                    val cDate = ev.captureDate.toRequestBody(textPlain)
                    val lat = ev.latitude.toString().toRequestBody(textPlain)
                    val lon = ev.longitude.toString().toRequestBody(textPlain)
                    val platform = "Android-Native".toRequestBody(textPlain)
                    val notes = "GPS accuracy +/-${ev.accuracyMeters}m; client sha256=${ev.sha256}"
                        .toRequestBody(textPlain)

                    val uploadResp = api.uploadEvidence(
                        file = body,
                        projectId = pId,
                        recordId = rId,
                        kind = kind,
                        captureDate = cDate,
                        latitude = lat,
                        longitude = lon,
                        altitudeM = null,
                        platform = platform,
                        notes = notes
                    )
                    if (uploadResp.isSuccessful && uploadResp.body() != null) {
                        val evidenceDto = uploadResp.body()!!.evidence
                        store.markEvidenceUploaded(
                            id = ev.id,
                            status = "UPLOADED",
                            remoteId = evidenceDto.id,
                            cid = evidenceDto.ipfsCid,
                            scanStatus = evidenceDto.scanStatus
                        )
                    } else {
                        store.markEvidenceRetry(ev.id, "Upload failed: HTTP ${uploadResp.code()}")
                        return SyncOutcome.RETRY
                    }
                }

                // 3. Submit record for verification once all attached evidence items are uploaded
                val remainingUnsynced = store.getUnsyncedEvidenceCount(record.localId)
                if (remainingUnsynced == 0 && !remoteId.isNullOrBlank()) {
                    val submitResp = api.submitRecord(remoteId)
                    if (submitResp.isSuccessful) {
                        store.updateRecordSyncStatus(record.localId, "SYNCED", remoteId)
                    } else {
                        return SyncOutcome.RETRY
                    }
                }
            }

            SyncOutcome.SUCCESS
        } catch (_: Exception) {
            SyncOutcome.RETRY
        }
    }
}

class SyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    private val db = AppDatabase.getDatabase(appContext)
    private val api = (appContext as BlueCarbonApp).apiService
    private val coordinator = SyncCoordinator(RoomSyncStore(db), api)

    override suspend fun doWork(): Result {
        return when (coordinator.syncPending()) {
            SyncOutcome.SUCCESS -> Result.success()
            SyncOutcome.RETRY -> Result.retry()
        }
    }
}

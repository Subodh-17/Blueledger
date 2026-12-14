package org.bluecarbon.mrv.data.repository

import com.google.gson.Gson
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.data.db.RecordDao
import java.util.UUID

data class LegacyRecoveryCounts(val records: Int, val photos: Int) {
    val needsRecovery: Boolean get() = records > 0 || photos > 0

    companion object {
        val NONE = LegacyRecoveryCounts(0, 0)
    }
}

class RecordRepository(
    private val recordDao: RecordDao,
    private val gson: Gson,
    private val currentUserIdProvider: () -> String? = { null }
) {
    val records: Flow<List<LocalRecord>> = recordDao.getAllRecords()

    fun recordsForUser(ownerUserId: String): Flow<List<LocalRecord>> =
        recordDao.getRecordsForOwner(ownerUserId)

    fun otherUsersProtectedCount(currentUserId: String): Flow<Int> =
        recordDao.getOtherUsersProtectedCount(currentUserId)

    /** Unsynced pre-v3 records/photos with no recorded owner, held for administrator recovery (C-03). */
    fun legacyRecoveryCounts(): Flow<LegacyRecoveryCounts> =
        combine(
            recordDao.getLegacyUnownedUnsyncedRecordCount(),
            recordDao.getLegacyUnownedUnsyncedEvidenceCount()
        ) { records, photos -> LegacyRecoveryCounts(records, photos) }

    suspend fun createDraft(
        projectId: String,
        projectCode: String,
        activityType: String = "MONITORING_SURVEY",
        activityDate: String,
        areaHa: Double,
        latitude: Double? = null,
        longitude: Double? = null,
        accuracyMeters: Float? = null,
        ecosystemType: String,
        methodologyVersion: String = "IPCC-WS2013-T1-v1",
        measurements: Map<String, Any>,
        notes: String?,
        ownerUserId: String? = currentUserIdProvider()
    ): LocalRecord {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) {
            throw SecurityException("Authenticated user identity required to create offline record.")
        }

        val localId = UUID.randomUUID().toString()
        val clientRef = "andr_${localId.replace("-", "")}"
        val record = LocalRecord(
            localId = localId,
            ownerUserId = verifiedOwnerId,
            clientRef = clientRef,
            projectId = projectId,
            projectCode = projectCode,
            activityType = activityType,
            activityDate = activityDate,
            areaHa = areaHa,
            latitude = latitude,
            longitude = longitude,
            accuracyMeters = accuracyMeters,
            ecosystemType = ecosystemType,
            methodologyVersion = methodologyVersion,
            measurementsJson = gson.toJson(measurements),
            notes = notes,
            syncStatus = "LOCAL_DRAFT"
        )
        recordDao.insertRecord(record)
        return record
    }

    suspend fun updateLocationIfMissing(
        localId: String,
        latitude: Double,
        longitude: Double,
        accuracyMeters: Float,
        ownerUserId: String? = currentUserIdProvider()
    ) {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) {
            throw SecurityException("Authenticated user identity required to update record location.")
        }
        val updated = recordDao.updateLocationIfMissingForOwner(
            localId = localId,
            ownerUserId = verifiedOwnerId,
            latitude = latitude,
            longitude = longitude,
            accuracyMeters = accuracyMeters
        )
        if (updated == 0) {
            throw SecurityException("Record not found or belongs to a different user.")
        }
    }

    suspend fun queueForSync(
        localId: String,
        ownerUserId: String? = currentUserIdProvider()
    ) {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) {
            throw SecurityException("Authenticated user identity required to queue record for sync.")
        }
        val updated = recordDao.markPendingSyncForOwner(localId, verifiedOwnerId)
        if (updated == 0) {
            throw SecurityException("Record not found or belongs to a different user.")
        }
    }

    /** Re-queues SYNC_FAILED records and their REJECTED evidence strictly for [ownerUserId]. */
    suspend fun requeueFailed(ownerUserId: String? = currentUserIdProvider()): Int {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) return 0
        return recordDao.requeueFailedForOwner(verifiedOwnerId)
    }

    suspend fun getRecordById(localId: String): LocalRecord? = recordDao.getRecordById(localId)

    suspend fun getRecordForOwner(localId: String, ownerUserId: String): LocalRecord? {
        if (ownerUserId.isBlank()) return null
        return recordDao.getRecordByIdForOwner(localId, ownerUserId)
    }
}

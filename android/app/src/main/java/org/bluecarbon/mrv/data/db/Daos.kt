package org.bluecarbon.mrv.data.db

import androidx.room.*
import kotlinx.coroutines.flow.Flow

@Dao
interface ProjectDao {
    @Query("SELECT * FROM local_projects ORDER BY name ASC")
    fun getAllProjects(): Flow<List<LocalProject>>

    @Query(
        """
        SELECT p.* FROM local_projects p
        INNER JOIN user_projects up ON up.projectId = p.id
        WHERE up.userId = :userId
        ORDER BY p.name ASC
        """
    )
    fun getProjectsForUser(userId: String): Flow<List<LocalProject>>

    @Query("SELECT * FROM local_projects WHERE id = :id")
    suspend fun getProjectById(id: String): LocalProject?

    /**
     * Insert new projects and update existing ones in place.
     *
     * Never use OnConflictStrategy.REPLACE here: REPLACE deletes the existing row before inserting,
     * and because local_records -> local_projects and local_evidence_queue -> local_records are
     * ON DELETE CASCADE (with PRAGMA foreign_keys = ON), a project refresh would silently wipe every
     * unsynced field record and evidence row of that project. @Upsert updates instead of deleting.
     */
    @Upsert
    suspend fun upsertProjects(projects: List<LocalProject>)

    @Upsert
    suspend fun upsertUserProjectRefs(refs: List<UserProjectCrossRef>)

    @Query("DELETE FROM user_projects WHERE userId = :userId")
    suspend fun clearUserProjectRefs(userId: String)

    /**
     * Updates cached projects safely via @Upsert and refreshes only the signed-in user's mapping
     * rows without ever deleting parent local_projects rows.
     */
    @Transaction
    suspend fun replaceUserProjectAssignments(userId: String, projects: List<LocalProject>) {
        upsertProjects(projects)
        clearUserProjectRefs(userId)
        if (projects.isNotEmpty()) {
            upsertUserProjectRefs(projects.map { UserProjectCrossRef(userId = userId, projectId = it.id) })
        }
    }
}

@Dao
interface RecordDao {
    @Query("SELECT * FROM local_records WHERE ownerUserId = :ownerUserId AND ownerUserId != '' ORDER BY createdAt DESC")
    fun getRecordsForOwner(ownerUserId: String): Flow<List<LocalRecord>>

    @Query("SELECT COUNT(*) FROM local_records WHERE ownerUserId != '' AND ownerUserId != :currentUserId AND syncStatus IN ('LOCAL_DRAFT', 'SYNC_PENDING', 'SYNCING', 'SYNC_FAILED')")
    fun getOtherUsersProtectedCount(currentUserId: String): Flow<Int>

    /**
     * C-03: records written before schema v3 have no owner (ownerUserId = '') and are quarantined: never
     * shown, synced or attributed to whoever signs in. Counts those not yet confirmed on the server, so the
     * app can tell field staff that data needs administrator recovery instead of stranding it silently.
     * Counts only; never exposes the rows' content.
     */
    @Query("SELECT COUNT(*) FROM local_records WHERE ownerUserId = '' AND syncStatus != 'SYNCED'")
    fun getLegacyUnownedUnsyncedRecordCount(): Flow<Int>

    /** Legacy (pre-v3, ownerless) evidence photos not yet uploaded. */
    @Query("SELECT COUNT(*) FROM local_evidence_queue WHERE ownerUserId = '' AND syncStatus != 'UPLOADED'")
    fun getLegacyUnownedUnsyncedEvidenceCount(): Flow<Int>

    @Query("SELECT * FROM local_records ORDER BY createdAt DESC")
    fun getAllRecords(): Flow<List<LocalRecord>>

    @Query("SELECT * FROM local_records WHERE localId = :localId")
    suspend fun getRecordById(localId: String): LocalRecord?

    @Query("SELECT * FROM local_records WHERE localId = :localId AND ownerUserId = :ownerUserId AND ownerUserId != ''")
    suspend fun getRecordByIdForOwner(localId: String, ownerUserId: String): LocalRecord?

    @Query("SELECT * FROM local_records WHERE ownerUserId = :ownerUserId AND ownerUserId != '' AND syncStatus IN ('SYNC_PENDING', 'SYNCING') ORDER BY createdAt ASC")
    suspend fun getPendingRecordsForOwner(ownerUserId: String): List<LocalRecord>

    @Query("SELECT * FROM local_records WHERE syncStatus IN ('SYNC_PENDING', 'SYNCING') ORDER BY createdAt ASC")
    suspend fun getPendingRecords(): List<LocalRecord>

    /** Plain insert (ABORT on conflict): replacing a record would cascade-delete its evidence. */
    @Insert
    suspend fun insertRecord(record: LocalRecord)

    @Update
    suspend fun updateRecord(record: LocalRecord)

    @Query("UPDATE local_records SET syncStatus = :status, remoteId = :remoteId, updatedAt = :timestamp WHERE localId = :localId")
    suspend fun updateSyncStatus(localId: String, status: String, remoteId: String?, timestamp: Long = System.currentTimeMillis())

    @Query("UPDATE local_records SET syncStatus = 'SYNC_PENDING', updatedAt = :timestamp WHERE localId = :localId AND ownerUserId = :ownerUserId AND ownerUserId != ''")
    suspend fun markPendingSyncForOwner(localId: String, ownerUserId: String, timestamp: Long = System.currentTimeMillis()): Int

    @Query("UPDATE local_records SET syncStatus = 'SYNC_PENDING', updatedAt = :timestamp WHERE localId = :localId")
    suspend fun markPendingSync(localId: String, timestamp: Long = System.currentTimeMillis())

    @Query("UPDATE local_records SET latitude = COALESCE(latitude, :latitude), longitude = COALESCE(longitude, :longitude), accuracyMeters = COALESCE(accuracyMeters, :accuracyMeters), updatedAt = :timestamp WHERE localId = :localId AND ownerUserId = :ownerUserId AND ownerUserId != ''")
    suspend fun updateLocationIfMissingForOwner(localId: String, ownerUserId: String, latitude: Double, longitude: Double, accuracyMeters: Float, timestamp: Long = System.currentTimeMillis()): Int

    @Query("UPDATE local_records SET latitude = COALESCE(latitude, :latitude), longitude = COALESCE(longitude, :longitude), accuracyMeters = COALESCE(accuracyMeters, :accuracyMeters), updatedAt = :timestamp WHERE localId = :localId")
    suspend fun updateLocationIfMissing(localId: String, latitude: Double, longitude: Double, accuracyMeters: Float, timestamp: Long = System.currentTimeMillis())

    /**
     * Requeues only evidence rejected for retryable reasons (HTTP errors, duplicate-lookup misses).
     * Integrity and metadata rejections keep their REJECTED status and reason: retrying cannot fix tampered
     * bytes, a server hash mismatch or invalid GPS, and the record stays SYNC_FAILED until re-captured.
     */
    @Query("UPDATE local_evidence_queue SET syncStatus = 'PENDING_UPLOAD', scanStatus = NULL, lastError = NULL WHERE syncStatus = 'REJECTED' AND ownerUserId = :ownerUserId AND ownerUserId != '' AND (scanStatus IS NULL OR scanStatus NOT IN ('INVALID_LOCAL_HASH','INVALID_GPS_METADATA','INTEGRITY_MISMATCH','MISSING_SERVER_SHA256','SERVER_HASH_MISMATCH','INVALID_SERVER_METADATA')) AND localRecordId IN (SELECT localId FROM local_records WHERE syncStatus = 'SYNC_FAILED' AND ownerUserId = :ownerUserId)")
    suspend fun requeueRejectedEvidenceOfFailedRecordsForOwner(ownerUserId: String): Int

    @Query("UPDATE local_records SET syncStatus = 'SYNC_PENDING', updatedAt = :timestamp WHERE syncStatus = 'SYNC_FAILED' AND ownerUserId = :ownerUserId AND ownerUserId != ''")
    suspend fun requeueFailedRecordsOnlyForOwner(ownerUserId: String, timestamp: Long = System.currentTimeMillis()): Int

    /**
     * User-initiated retry scoped strictly to [ownerUserId]: puts SYNC_FAILED records back in the queue
     * together with evidence REJECTED for retryable reasons. FILE_MISSING items and integrity/metadata
     * rejections (see [requeueRejectedEvidenceOfFailedRecordsForOwner]) keep their status and reason, so the
     * record fails again on the next pass instead of being submitted without that photo.
     */
    @Transaction
    suspend fun requeueFailedForOwner(ownerUserId: String): Int {
        if (ownerUserId.isBlank()) return 0
        requeueRejectedEvidenceOfFailedRecordsForOwner(ownerUserId)
        return requeueFailedRecordsOnlyForOwner(ownerUserId)
    }

    @Delete
    suspend fun deleteRecord(record: LocalRecord)
}

@Dao
interface EvidenceDao {
    @Query("SELECT * FROM local_evidence_queue WHERE localRecordId = :localRecordId")
    fun getEvidenceForRecord(localRecordId: String): Flow<List<LocalEvidence>>

    @Query("SELECT * FROM local_evidence_queue WHERE localRecordId = :localRecordId AND ownerUserId = :ownerUserId AND ownerUserId != ''")
    fun getEvidenceForRecordForOwner(localRecordId: String, ownerUserId: String): Flow<List<LocalEvidence>>

    @Query("SELECT * FROM local_evidence_queue WHERE localRecordId = :localRecordId ORDER BY createdAt ASC")
    suspend fun getEvidenceListForRecord(localRecordId: String): List<LocalEvidence>

    @Query("SELECT * FROM local_evidence_queue WHERE localRecordId = :localRecordId AND ownerUserId = :ownerUserId AND ownerUserId != '' ORDER BY createdAt ASC")
    suspend fun getEvidenceListForRecordForOwner(localRecordId: String, ownerUserId: String): List<LocalEvidence>

    @Query("SELECT * FROM local_evidence_queue WHERE localRecordId = :localRecordId AND sha256 = :sha256 LIMIT 1")
    suspend fun findBySha(localRecordId: String, sha256: String): LocalEvidence?

    @Query("SELECT * FROM local_evidence_queue WHERE syncStatus = 'PENDING_UPLOAD' ORDER BY createdAt ASC")
    suspend fun getPendingEvidence(): List<LocalEvidence>

    @Query("SELECT COUNT(*) FROM local_evidence_queue WHERE localRecordId = :localRecordId AND syncStatus != 'UPLOADED'")
    suspend fun getUnsyncedEvidenceCount(localRecordId: String): Int

    @Insert
    suspend fun insertEvidence(evidence: LocalEvidence)

    @Update
    suspend fun updateEvidence(evidence: LocalEvidence)

    @Query("UPDATE local_evidence_queue SET syncStatus = :status, remoteEvidenceId = :remoteId, ipfsCid = :cid, scanStatus = :scanStatus WHERE id = :id")
    suspend fun markUploaded(id: String, status: String, remoteId: String?, cid: String?, scanStatus: String?)

    @Query("UPDATE local_evidence_queue SET syncStatus = 'PENDING_UPLOAD', retryCount = retryCount + 1, lastError = :error WHERE id = :id")
    suspend fun markRetry(id: String, error: String)

    @Delete
    suspend fun deleteEvidence(evidence: LocalEvidence)
}

@Dao
interface SyncTransactionDao {
    @Query("SELECT * FROM sync_transactions WHERE idempotencyKey = :key")
    suspend fun getTransaction(key: String): SyncTransaction?

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun recordTransaction(transaction: SyncTransaction)
}

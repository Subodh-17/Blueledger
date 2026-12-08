package org.bluecarbon.mrv

import androidx.sqlite.db.SupportSQLiteDatabase
import kotlinx.coroutines.test.runTest
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody
import okhttp3.ResponseBody.Companion.toResponseBody
import org.bluecarbon.mrv.data.api.*
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.sync.SyncCoordinator
import org.bluecarbon.mrv.sync.SyncOutcome
import org.bluecarbon.mrv.sync.SyncStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import retrofit2.Response
import java.io.File
import java.lang.reflect.Proxy

class SyncAndMigrationTest {

    private class InMemorySyncStore(
        initialRecords: List<LocalRecord>,
        initialEvidence: List<LocalEvidence>
    ) : SyncStore {
        val records = initialRecords.associateBy { it.localId }.toMutableMap()
        val evidence = initialEvidence.associateBy { it.id }.toMutableMap()

        override suspend fun getPendingRecords(): List<LocalRecord> =
            records.values
                .filter { it.syncStatus == "SYNC_PENDING" || it.syncStatus == "SYNCING" }
                .sortedBy { it.createdAt }

        override suspend fun updateRecordSyncStatus(localId: String, status: String, remoteId: String?) {
            val existing = records[localId] ?: return
            records[localId] = existing.copy(syncStatus = status, remoteId = remoteId)
        }

        override suspend fun getPendingEvidenceForRecord(localRecordId: String): List<LocalEvidence> =
            evidence.values
                .filter { it.localRecordId == localRecordId && (it.syncStatus == "PENDING_UPLOAD" || it.syncStatus == "UPLOADING") }
                .sortedBy { it.createdAt }

        override suspend fun getUnsyncedEvidenceCount(localRecordId: String): Int =
            evidence.values.count { it.localRecordId == localRecordId && it.syncStatus != "UPLOADED" }

        override suspend fun markEvidenceUploaded(
            id: String,
            status: String,
            remoteId: String?,
            cid: String?,
            scanStatus: String?
        ) {
            val existing = evidence[id] ?: return
            evidence[id] = existing.copy(
                syncStatus = status,
                remoteEvidenceId = remoteId,
                ipfsCid = cid,
                scanStatus = scanStatus
            )
        }

        override suspend fun markEvidenceRetry(id: String, error: String) {
            val existing = evidence[id] ?: return
            evidence[id] = existing.copy(
                syncStatus = "PENDING_UPLOAD",
                retryCount = existing.retryCount + 1,
                lastError = error
            )
        }
    }

    private class FakeSyncApi(
        private val failSubmit: Boolean = false
    ) : MrvApiService {
        val createdRequests = mutableListOf<CreateRecordRequest>()
        val uploadedRecordIds = mutableListOf<String>()
        val submittedRecordIds = mutableListOf<String>()

        override suspend fun login(request: LoginRequest): Response<LoginResponse> =
            throw UnsupportedOperationException()

        override suspend fun getProjects(): Response<ProjectListResponse> =
            throw UnsupportedOperationException()

        override suspend fun createRecord(request: CreateRecordRequest): Response<RecordResponse> {
            createdRequests.add(request)
            return Response.success(
                RecordResponse(
                    RecordDto(
                        id = "99",
                        projectId = request.projectId,
                        code = "MR-00099",
                        status = "DRAFT",
                        activityType = request.activityType,
                        activityDate = request.activityDate,
                        areaHa = request.areaHa,
                        clientRef = request.clientRef
                    )
                )
            )
        }

        override suspend fun uploadEvidence(
            file: MultipartBody.Part,
            projectId: RequestBody,
            recordId: RequestBody,
            kind: RequestBody,
            captureDate: RequestBody,
            latitude: RequestBody?,
            longitude: RequestBody?,
            altitudeM: RequestBody?,
            platform: RequestBody?,
            notes: RequestBody?
        ): Response<EvidenceUploadResponse> {
            uploadedRecordIds.add("uploaded")
            return Response.success(
                EvidenceUploadResponse(
                    EvidenceDto(
                        id = "501",
                        projectId = "1",
                        recordId = "99",
                        kind = "FIELD_PHOTO",
                        sha256 = "deadbeef",
                        ipfsCid = null,
                        ipfsStatus = "NOT_CONFIGURED",
                        scanStatus = "CLEAN"
                    )
                )
            )
        }

        override suspend fun submitRecord(recordId: String): Response<SubmitRecordResponse> {
            submittedRecordIds.add(recordId)
            if (failSubmit) {
                return Response.error(500, """{"error":"submit failed"}""".toResponseBody("application/json".toMediaTypeOrNull()))
            }
            return Response.success(
                SubmitRecordResponse(
                    record = RecordDto(
                        id = recordId,
                        projectId = "1",
                        code = "MR-00099",
                        status = "SUBMITTED",
                        activityType = "MONITORING_SURVEY",
                        activityDate = "2026-10-26",
                        areaHa = 5.0
                    )
                )
            )
        }

        override suspend fun checkHealth(): Response<Map<String, Any>> =
            throw UnsupportedOperationException()
    }

    @Test
    fun databaseSchema_v2IncludesExplicitMigrationWithoutDestructiveFallback() {
        assertEquals(1, AppDatabase.MIGRATION_1_2.startVersion)
        assertEquals(2, AppDatabase.MIGRATION_1_2.endVersion)

        val schemaV2 = File("schemas/org.bluecarbon.mrv.data.db.AppDatabase/2.json")
        if (schemaV2.exists()) {
            val schemaText = schemaV2.readText()
            assertTrue(schemaText.contains("\"version\": 2"))
            assertTrue(schemaText.contains("\"activityType\""))
            assertTrue(schemaText.contains("\"locationAccuracyM\""))
        }

        val executedSql = mutableListOf<String>()
        val dbProxy = Proxy.newProxyInstance(
            SupportSQLiteDatabase::class.java.classLoader,
            arrayOf(SupportSQLiteDatabase::class.java)
        ) { _, method, args ->
            if (method.name == "execSQL" && args != null && args.isNotEmpty()) {
                executedSql.add(args[0].toString())
            }
            null
        } as SupportSQLiteDatabase

        AppDatabase.MIGRATION_1_2.migrate(dbProxy)
        assertTrue(executedSql.any { it.contains("ADD COLUMN activityType TEXT NOT NULL DEFAULT 'MONITORING_SURVEY'") })
        assertTrue(executedSql.any { it.contains("ADD COLUMN latitude REAL") })
        assertTrue(executedSql.any { it.contains("ADD COLUMN longitude REAL") })
        assertTrue(executedSql.any { it.contains("ADD COLUMN locationAccuracyM REAL") })
    }

    @Test
    fun syncCoordinator_resumesInterruptedSyncingRecordAndRetriesSubmitFailures() = runTest {
        val tempFile = File.createTempFile("mrv_sync_test", ".png")
        try {
            tempFile.writeBytes(byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47))
            val localId = "550e8400-e29b-41d4-a716-446655440099"
            val syncingRecord = LocalRecord(
                localId = localId,
                remoteId = "99",
                projectId = "1",
                projectCode = "BCP-0001",
                activityType = "MONITORING_SURVEY",
                activityDate = "2026-10-26",
                latitude = 21.95,
                longitude = 89.18,
                locationAccuracyM = 5.0f,
                areaHa = 5.0,
                ecosystemType = "MANGROVE",
                methodologyVersion = "IPCC-WS2013-T1-v1",
                measurementsJson = """{"canopy_cover_pct":60.0}""",
                notes = "Survey ok",
                syncStatus = "SYNCING"
            )
            val ev = LocalEvidence(
                id = "ev-99",
                localRecordId = localId,
                filePath = tempFile.absolutePath,
                fileName = tempFile.name,
                mimeType = "image/png",
                sha256 = "abc123",
                kind = "FIELD_PHOTO",
                latitude = 21.95,
                longitude = 89.18,
                accuracyMeters = 5.0f,
                captureDate = "2026-10-26",
                syncStatus = "PENDING_UPLOAD"
            )

            // 1. If submitRecord fails after upload, SyncCoordinator returns RETRY and leaves status SYNCING
            val failingStore = InMemorySyncStore(listOf(syncingRecord), listOf(ev))
            val failingApi = FakeSyncApi(failSubmit = true)
            val firstOutcome = SyncCoordinator(failingStore, failingApi).syncPending()
            assertEquals(SyncOutcome.RETRY, firstOutcome)
            assertEquals(0, failingApi.createdRequests.size) // skipped createRecord since remoteId exists
            assertEquals(1, failingApi.uploadedRecordIds.size)
            assertEquals(1, failingApi.submittedRecordIds.size)
            assertEquals("UPLOADED", failingStore.evidence["ev-99"]?.syncStatus)
            assertEquals("SYNCING", failingStore.records[localId]?.syncStatus)

            // 2. Subsequent retry sees all evidence UPLOADED, retries submitRecord, and marks SYNCED
            val okApi = FakeSyncApi(failSubmit = false)
            val secondOutcome = SyncCoordinator(failingStore, okApi).syncPending()
            assertEquals(SyncOutcome.SUCCESS, secondOutcome)
            assertEquals("SYNCED", failingStore.records[localId]?.syncStatus)
            assertEquals(1, okApi.submittedRecordIds.size)
            assertFalse(failingStore.getPendingRecords().any { it.localId == localId })
        } finally {
            tempFile.delete()
        }
    }

    @Test
    fun syncCoordinator_createsSyncPendingRecordWithClientRefAndActivityType() = runTest {
        val tempFile = File.createTempFile("mrv_sync_new", ".png")
        try {
            tempFile.writeBytes(byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47))
            val localId = "550e8400-e29b-41d4-a716-446655440100"
            val pendingRecord = LocalRecord(
                localId = localId,
                remoteId = null,
                projectId = "7",
                projectCode = "BCP-0007",
                activityType = "PLANTING",
                activityDate = "2026-10-26",
                latitude = null,
                longitude = null,
                locationAccuracyM = null,
                areaHa = 12.5,
                ecosystemType = "MANGROVE",
                methodologyVersion = "IPCC-WS2013-T1-v1",
                measurementsJson = """{"canopy_cover_pct":55.0}""",
                notes = "Mangrove planting sector B",
                syncStatus = "SYNC_PENDING"
            )
            val ev = LocalEvidence(
                id = "ev-100",
                localRecordId = localId,
                filePath = tempFile.absolutePath,
                fileName = tempFile.name,
                mimeType = "image/png",
                sha256 = "feedface",
                kind = "FIELD_PHOTO",
                latitude = 21.91,
                longitude = 89.11,
                accuracyMeters = 4.2f,
                captureDate = "2026-10-26",
                syncStatus = "PENDING_UPLOAD"
            )

            val store = InMemorySyncStore(listOf(pendingRecord), listOf(ev))
            val api = FakeSyncApi(failSubmit = false)
            val outcome = SyncCoordinator(store, api).syncPending()

            assertEquals(SyncOutcome.SUCCESS, outcome)
            assertEquals(1, api.createdRequests.size)
            val created = api.createdRequests[0]
            assertEquals(localId, created.clientRef)
            assertEquals("PLANTING", created.activityType)
            assertEquals("Mangrove planting sector B", created.observations)
            assertEquals(21.91, created.latitude!!, 1e-6)
            assertEquals(89.11, created.longitude!!, 1e-6)
            assertEquals("SYNCED", store.records[localId]?.syncStatus)
        } finally {
            tempFile.delete()
        }
    }
}

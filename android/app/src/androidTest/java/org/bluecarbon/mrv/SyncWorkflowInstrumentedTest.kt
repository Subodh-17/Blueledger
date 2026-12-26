package org.bluecarbon.mrv

import android.content.Context
import android.graphics.Bitmap
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.ListenableWorker
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.QueueDispatcher
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.sync.SyncWorker
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

/**
 * Exercises SyncWorker.syncPending against MockWebServer responses copied from the real backend:
 * integer ids, snake_case columns, `{ error, details, requestId }` error bodies.
 * Covers F-02, F-03, F-05, F-06, F-07, F-08 (idempotent submit/create), and F-12 (hash & GPS integrity).
 */
@RunWith(AndroidJUnit4::class)
class SyncWorkflowInstrumentedTest {

    private lateinit var context: Context
    private lateinit var db: AppDatabase
    private lateinit var server: MockWebServer
    private lateinit var api: MrvApiService
    private lateinit var recordRepo: RecordRepository
    private lateinit var evidenceRepo: EvidenceRepository
    private val tempFiles = mutableListOf<File>()

    private val projectId = "7"
    private val ownerId = "3"

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        server = MockWebServer()
        (server.dispatcher as QueueDispatcher).setFailFast(true)
        server.start()

        val client = OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .readTimeout(5, TimeUnit.SECONDS)
            .build()
        api = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .client(client)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(MrvApiService::class.java)

        recordRepo = RecordRepository(db.recordDao(), Gson()) { ownerId }
        evidenceRepo = EvidenceRepository(db.evidenceDao(), db.recordDao()) { ownerId }

        runBlocking {
            db.projectDao().upsertProjects(
                listOf(
                    LocalProject(
                        id = projectId,
                        code = "BCP-0007",
                        name = "Sync Verification Site",
                        ecosystemType = "MANGROVE",
                        climateRegion = "TROPICAL_WET",
                        boundaryGeoJson = null,
                        status = "ACTIVE"
                    )
                )
            )
        }
    }

    @After
    fun tearDown() {
        db.close()
        server.shutdown()
        tempFiles.forEach { if (it.exists()) it.delete() }
    }

    private fun recordBody(
        id: Int,
        status: String = "DRAFT",
        clientRef: String = "andr_x",
        submittedBy: Int = 3
    ) = """
        {"record":{"id":$id,"code":"MR-${"%05d".format(id)}","project_id":7,"submitted_by":$submittedBy,"activity_type":"PLANTING",
        "activity_date":"2026-12-04T00:00:00.000Z","latitude":"16.900400","longitude":"82.200400","location_accuracy_m":"3.50",
        "area_ha":"5.50","observations":"Sapling plot north","measurements":{"canopy_cover_pct":50},"status":"$status",
        "revision":0,"client_ref":"$clientRef","created_at":"2026-12-04T09:00:00.000Z"}}
    """.trimIndent()

    private fun evidenceObject(id: Int, recordId: Int?, sha256: String?) = """
        {"id":$id,"code":"EV-${"%05d".format(id)}","project_id":7,"record_id":${recordId ?: "null"},"filename":"photo.jpg",
        "kind":"FIELD_PHOTO","captured_at":"2026-12-04T00:00:00.000Z","latitude":"16.900400","longitude":"82.200400",
        "sha256":${if (sha256 == null) "null" else "\"$sha256\""},"ipfs_cid":null,"ipfs_status":"NOT_CONFIGURED","mime_type":"image/jpeg","size_bytes":2048,
        "processing_status":"HASHED","verification_status":"PENDING","scan_status":"NOT_SCANNED","encrypted":false,
        "has_file":true,"storage_status":"STORED"}
    """.trimIndent()

    private fun evidenceBody(id: Int, recordId: Int, sha256: String?) = """{"evidence":${evidenceObject(id, recordId, sha256)}}"""

    private fun evidenceListBody(vararg items: String) =
        """{"evidence":[${items.joinToString(",")}],"pagination":{"page":1,"pageSize":25,"total":${items.size},"totalPages":1,"sort":"created","dir":"desc"}}"""

    private fun duplicateBody(code: String) =
        """{"error":"This exact file is already registered as $code for this project","details":{"duplicateOf":"$code"},"requestId":"req-dup"}"""

    private val expiredBody = """{"error":"Invalid or expired token","requestId":"req-401"}"""

    private fun json(code: Int, body: String) = MockResponse().setResponseCode(code)
        .setHeader("Content-Type", "application/json").setBody(body)

    private fun createTestJpeg(name: String): File {
        val file = File(context.cacheDir, name).also { tempFiles += it }
        val bmp = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888)
        FileOutputStream(file).use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        bmp.recycle()
        return file
    }

    private suspend fun queuedDraftWithPhoto(photoName: String): Pair<LocalRecord, LocalEvidence> {
        val draft = recordRepo.createDraft(
            projectId = projectId,
            projectCode = "BCP-0007",
            activityType = "PLANTING",
            activityDate = "2026-12-04",
            areaHa = 5.5,
            ecosystemType = "MANGROVE",
            measurements = mapOf("canopy_cover_pct" to 50),
            notes = "Sapling plot north"
        )
        val ev = evidenceRepo.attachEvidence(
            localRecordId = draft.localId,
            file = createTestJpeg(photoName),
            captureDate = "2026-12-04",
            latitude = 16.9004,
            longitude = 82.2004,
            accuracyMeters = 3.5f
        )
        recordRepo.updateLocationIfMissing(draft.localId, 16.9004, 82.2004, 3.5f)
        recordRepo.queueForSync(draft.localId)
        return draft to ev
    }

    private fun take(): RecordedRequest = server.takeRequest(5, TimeUnit.SECONDS)
        ?: throw AssertionError("expected another request")

    private suspend fun record(localId: String) = db.recordDao().getRecordById(localId)!!
    private suspend fun evidence(localId: String) = db.evidenceDao().getEvidenceListForRecord(localId).single()

    @Test
    fun happyPath_realBackendShapes_createsUploadsAndSubmits() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("happy_sync.jpg")
        server.enqueue(json(201, recordBody(101, clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(201, 101, ev.sha256)))
        server.enqueue(json(200, recordBody(101, "SUBMITTED", clientRef = draft.clientRef)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        val create = take()
        assertThat(create.path).isEqualTo("/api/records")
        val createBody = create.body.readUtf8()
        assertThat(createBody).contains(""""projectId":"7"""")
        assertThat(createBody).contains(""""activityType":"PLANTING"""")
        assertThat(createBody).contains(""""observations":"Sapling plot north"""")
        assertThat(createBody).contains(""""clientRef":"${draft.clientRef}"""")
        assertThat(createBody).contains(""""latitude":16.9004""")

        val upload = take()
        assertThat(upload.path).isEqualTo("/api/evidence")
        val uploadBody = upload.body.readUtf8()
        assertThat(uploadBody).contains("name=\"recordId\"")
        assertThat(uploadBody).contains("name=\"accuracyMeters\"")
        assertThat(uploadBody).contains("3.5")
        assertThat(uploadBody).contains(ev.sha256)
        assertThat(uploadBody).contains("2026-12-04")

        assertThat(take().path).isEqualTo("/api/records/101/submit")

        val r = record(draft.localId)
        assertThat(r.syncStatus).isEqualTo("SYNCED")
        assertThat(r.remoteId).isEqualTo("101")
        val e = evidence(draft.localId)
        assertThat(e.syncStatus).isEqualTo("UPLOADED")
        assertThat(e.remoteEvidenceId).isEqualTo("201")
        assertThat(e.scanStatus).isEqualTo("NOT_SCANNED")
        assertThat(server.requestCount).isEqualTo(3)
    }

    @Test
    fun transient503DuringEvidenceUpload_retriesWithoutDuplicateCreate() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("retry_sync.jpg")
        server.enqueue(json(201, recordBody(102, clientRef = draft.clientRef)))
        server.enqueue(json(503, """{"error":"The registry database is unavailable. Please try again shortly.","requestId":"r"}"""))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.retry())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")
        assertThat(record(draft.localId).remoteId).isEqualTo("102")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(evidence(draft.localId).retryCount).isEqualTo(1)

        server.enqueue(json(201, evidenceBody(202, 102, ev.sha256)))
        server.enqueue(json(200, recordBody(102, "SUBMITTED", clientRef = draft.clientRef)))
        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        assertThat(take().path).isEqualTo("/api/records")
        assertThat(take().path).isEqualTo("/api/evidence")
        assertThat(take().path).isEqualTo("/api/evidence")
        assertThat(take().path).isEqualTo("/api/records/102/submit")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
    }

    @Test
    fun permanent400ClientError_marksSyncFailedWithoutRetry() = runBlocking {
        val (draft, _) = queuedDraftWithPhoto("perm_error.jpg")
        server.enqueue(json(400, """{"error":"Validation failed","details":{"activityDate":"cannot be before the project start date"},"requestId":"r"}"""))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
    }

    @Test
    fun lostUploadResponse_thenDuplicate409_adoptsServerCopyAndSubmits() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("lost_response.jpg")
        server.enqueue(json(201, recordBody(103, clientRef = draft.clientRef)))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.retry())
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")

        server.enqueue(json(409, duplicateBody("EV-00203")))
        server.enqueue(json(200, evidenceListBody(evidenceObject(203, 103, ev.sha256))))
        server.enqueue(json(200, recordBody(103, "SUBMITTED", clientRef = draft.clientRef)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        assertThat(take().path).isEqualTo("/api/records")
        assertThat(take().path).isEqualTo("/api/evidence")
        assertThat(take().path).isEqualTo("/api/evidence")
        val lookup = take()
        assertThat(lookup.method).isEqualTo("GET")
        assertThat(lookup.requestUrl!!.encodedPath).isEqualTo("/api/evidence")
        assertThat(lookup.requestUrl!!.queryParameter("recordId")).isEqualTo("103")
        assertThat(lookup.requestUrl!!.queryParameter("q")).isEqualTo(ev.sha256)
        assertThat(take().path).isEqualTo("/api/records/103/submit")

        val e = evidence(draft.localId)
        assertThat(e.syncStatus).isEqualTo("UPLOADED")
        assertThat(e.remoteEvidenceId).isEqualTo("203")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
    }

    @Test
    fun duplicate409_whenSameImageBelongsToAnotherRecord_isRejected() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("reused_photo.jpg")
        server.enqueue(json(201, recordBody(104, clientRef = draft.clientRef)))
        server.enqueue(json(409, duplicateBody("EV-00150")))
        server.enqueue(json(200, evidenceListBody(evidenceObject(150, 99, ev.sha256))))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        val e = evidence(draft.localId)
        assertThat(e.syncStatus).isEqualTo("REJECTED")
        assertThat(e.scanStatus).isEqualTo("HTTP_409")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(server.requestCount).isEqualTo(3)
    }

    @Test
    fun attachingSameImageTwice_keepsOneQueueRow() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("double_tap.jpg")
        val again = evidenceRepo.attachEvidence(
            localRecordId = draft.localId,
            file = File(ev.filePath),
            captureDate = "2026-12-04",
            latitude = 16.9004,
            longitude = 82.2004,
            accuracyMeters = 3.5f
        )
        assertThat(again.id).isEqualTo(ev.id)
        assertThat(db.evidenceDao().getEvidenceListForRecord(draft.localId)).hasSize(1)
    }

    @Test
    fun concurrentSyncPasses_areSerialized_andUploadOnce() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("concurrent.jpg")
        server.enqueue(json(201, recordBody(105, clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(205, 105, ev.sha256)))
        server.enqueue(json(200, recordBody(105, "SUBMITTED", clientRef = draft.clientRef)))

        coroutineScope {
            val a = async(Dispatchers.IO) { SyncWorker.syncPending(db, api, ownerId) }
            val b = async(Dispatchers.IO) { SyncWorker.syncPending(db, api, ownerId) }
            assertThat(a.await()).isEqualTo(ListenableWorker.Result.success())
            assertThat(b.await()).isEqualTo(ListenableWorker.Result.success())
        }

        assertThat(server.requestCount).isEqualTo(3)
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
        assertThat(evidence(draft.localId).remoteEvidenceId).isEqualTo("205")
    }

    @Test
    fun expiredSession401_onCreate_preservesQueueAndReportsAuthBlocked() = runBlocking {
        val (draft, _) = queuedDraftWithPhoto("expired_create.jpg")
        server.enqueue(json(401, expiredBody))

        val outcome = SyncWorker.syncPendingDetailed(db, api, ownerId)
        assertThat(outcome.authBlocked).isTrue()

        val r = record(draft.localId)
        assertThat(r.syncStatus).isEqualTo("SYNC_PENDING")
        assertThat(r.remoteId).isNull()
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(server.requestCount).isEqualTo(1)
    }

    @Test
    fun expiredSession401_onUpload_keepsEvidencePending_andResumesAfterReLogin() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("expired_upload.jpg")
        server.enqueue(json(201, recordBody(106, clientRef = draft.clientRef)))
        server.enqueue(json(401, """{"error":"Session has been revoked; sign in again","requestId":"r"}"""))

        val outcome = SyncWorker.syncPendingDetailed(db, api, ownerId)
        assertThat(outcome.authBlocked).isTrue()
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")
        assertThat(record(draft.localId).remoteId).isEqualTo("106")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")

        server.enqueue(json(201, evidenceBody(206, 106, ev.sha256)))
        server.enqueue(json(200, recordBody(106, "SUBMITTED", clientRef = draft.clientRef)))
        val resumed = SyncWorker.syncPendingDetailed(db, api, ownerId)
        assertThat(resumed.authBlocked).isFalse()
        assertThat(resumed.result).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
        assertThat(server.requestCount).isEqualTo(4)
    }

    @Test
    fun expiredSession401_onSubmit_keepsRecordQueued() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("expired_submit.jpg")
        server.enqueue(json(201, recordBody(107, clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(207, 107, ev.sha256)))
        server.enqueue(json(401, expiredBody))

        val outcome = SyncWorker.syncPendingDetailed(db, api, ownerId)
        assertThat(outcome.authBlocked).isTrue()
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("UPLOADED")
    }

    @Test
    fun requeueFailed_resetsFailedRecordsAndRejectedEvidence_butNotMissingFiles() = runBlocking {
        val (rejectedDraft, rejectedEv) = queuedDraftWithPhoto("requeue_rejected.jpg")
        val (missingDraft, missingEv) = queuedDraftWithPhoto("requeue_missing.jpg")
        db.recordDao().updateSyncStatus(rejectedDraft.localId, "SYNC_FAILED", "108")
        db.evidenceDao().markUploaded(rejectedEv.id, "REJECTED", null, null, "HTTP_401")
        db.recordDao().updateSyncStatus(missingDraft.localId, "SYNC_FAILED", "109")
        db.evidenceDao().markUploaded(missingEv.id, "FILE_MISSING", null, null, null)

        assertThat(recordRepo.requeueFailed()).isEqualTo(2)

        assertThat(record(rejectedDraft.localId).syncStatus).isEqualTo("SYNC_PENDING")
        assertThat(record(rejectedDraft.localId).remoteId).isEqualTo("108")
        val e = evidence(rejectedDraft.localId)
        assertThat(e.syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(e.scanStatus).isNull()
        assertThat(evidence(missingDraft.localId).syncStatus).isEqualTo("FILE_MISSING")
    }

    // ── F-12: Evidence hash and GPS metadata integrity ──────────────────────

    @Test
    fun modifiedImageAfterHashing_refusesUploadAndMarksIntegrityMismatch() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("tampered.jpg")
        // Modify the file bytes after EvidenceRepository computed sha256
        File(ev.filePath).appendBytes(byteArrayOf(0x01, 0x02, 0x03))

        server.enqueue(json(201, recordBody(110, clientRef = draft.clientRef)))
        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        // /api/evidence must NOT have been called with corrupted bytes
        assertThat(server.requestCount).isEqualTo(1)
        assertThat(take().path).isEqualTo("/api/records")

        val e = evidence(draft.localId)
        assertThat(e.syncStatus).isEqualTo("REJECTED")
        assertThat(e.scanStatus).isEqualTo("INTEGRITY_MISMATCH")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_FAILED")
    }

    @Test
    fun serverEvidenceHashMismatchOrMissingMetadata_refusesCompletion() = runBlocking {
        val (draft1, _) = queuedDraftWithPhoto("hash_mismatch_server.jpg")
        server.enqueue(json(201, recordBody(111, clientRef = draft1.clientRef)))
        server.enqueue(json(201, evidenceBody(211, 111, "f".repeat(64)))) // mismatched server hash

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(evidence(draft1.localId).syncStatus).isEqualTo("REJECTED")
        assertThat(evidence(draft1.localId).scanStatus).isEqualTo("SERVER_HASH_MISMATCH")
        assertThat(record(draft1.localId).syncStatus).isEqualTo("SYNC_FAILED")

        val (draft2, _) = queuedDraftWithPhoto("missing_sha_server.jpg")
        server.enqueue(json(201, recordBody(112, clientRef = draft2.clientRef)))
        server.enqueue(json(201, evidenceBody(212, 112, null))) // missing server sha256 metadata

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(evidence(draft2.localId).syncStatus).isEqualTo("REJECTED")
        assertThat(evidence(draft2.localId).scanStatus).isEqualTo("MISSING_SERVER_SHA256")
        assertThat(record(draft2.localId).syncStatus).isEqualTo("SYNC_FAILED")
    }

    @Test
    fun missingAccuracyOrInvalidGpsInQueue_refusesUploadBeforeSending() = runBlocking {
        val draft = recordRepo.createDraft(
            projectId = projectId, projectCode = "BCP-0007", activityDate = "2026-12-04",
            areaHa = 2.0, ecosystemType = "MANGROVE", measurements = emptyMap(), notes = "Bad GPS queue row"
        )
        val photo = createTestJpeg("bad_gps_queue.jpg")
        val sha = org.bluecarbon.mrv.util.CryptoUtils.sha256(photo)
        db.evidenceDao().insertEvidence(
            LocalEvidence(
                id = "ev-bad-gps",
                localRecordId = draft.localId,
                ownerUserId = ownerId,
                filePath = photo.absolutePath,
                fileName = photo.name,
                mimeType = "image/jpeg",
                sha256 = sha,
                kind = "FIELD_PHOTO",
                latitude = 16.9,
                longitude = 82.2,
                accuracyMeters = 0f, // missing / zero accuracy
                captureDate = "2026-12-04",
                syncStatus = "PENDING_UPLOAD"
            )
        )
        recordRepo.queueForSync(draft.localId)

        server.enqueue(json(201, recordBody(113, clientRef = draft.clientRef)))
        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())

        assertThat(server.requestCount).isEqualTo(1)
        assertThat(evidence(draft.localId).scanStatus).isEqualTo("INVALID_GPS_METADATA")
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_FAILED")
    }

    // ── F-08: Idempotent record creation & submission ───────────────────────

    @Test
    fun lostCreateResponse_retriesSameClientRefAndCompletes() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("lost_create.jpg")
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.retry())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_PENDING")
        assertThat(record(draft.localId).remoteId).isNull()

        // Second pass sends identical clientRef; server returns existing created record id 114
        server.enqueue(json(201, recordBody(114, "DRAFT", clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(214, 114, ev.sha256)))
        server.enqueue(json(200, recordBody(114, "SUBMITTED", clientRef = draft.clientRef)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        val firstCreate = take()
        val secondCreate = take()
        assertThat(firstCreate.body.readUtf8()).contains(draft.clientRef)
        assertThat(secondCreate.body.readUtf8()).contains(draft.clientRef)
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
        assertThat(record(draft.localId).remoteId).isEqualTo("114")
    }

    @Test
    fun lostSubmitResponse_then409WithVerifiedSubmittedRecord_marksSynced() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("lost_submit.jpg")
        server.enqueue(json(201, recordBody(115, clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(215, 115, ev.sha256)))
        // Server commits SUBMITTED, response drops
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.retry())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("UPLOADED")

        // Next sync pass: skips create & upload, retries submit -> 409 -> verifies GET /api/records/115
        server.enqueue(json(409, """{"error":"Record is SUBMITTED; only DRAFT or NEEDS_REVISION records can be submitted"}"""))
        server.enqueue(json(200, recordBody(115, "SUBMITTED", clientRef = draft.clientRef, submittedBy = 3)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCED")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("UPLOADED")
        assertThat(take().path).isEqualTo("/api/records")
        assertThat(take().path).isEqualTo("/api/evidence")
        assertThat(take().path).isEqualTo("/api/records/115/submit")
        assertThat(take().path).isEqualTo("/api/records/115/submit")
        val verifyReq = take()
        assertThat(verifyReq.method).isEqualTo("GET")
        assertThat(verifyReq.path).isEqualTo("/api/records/115")
    }

    @Test
    fun submit409_unrelatedConflictOrStillDraftOrWrongClientRef_marksSyncFailedAndPreservesEvidence() = runBlocking {
        // Case A: project inactive -> server returns 409 while GET /api/records shows status still DRAFT
        val (draftA, evA) = queuedDraftWithPhoto("submit_409_draft.jpg")
        server.enqueue(json(201, recordBody(116, clientRef = draftA.clientRef)))
        server.enqueue(json(201, evidenceBody(216, 116, evA.sha256)))
        server.enqueue(json(409, """{"error":"Project is not active"}"""))
        server.enqueue(json(200, recordBody(116, "DRAFT", clientRef = draftA.clientRef)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draftA.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(draftA.localId).syncStatus).isEqualTo("UPLOADED")

        // Case B: unrelated record (client_ref mismatch) -> never mark SYNCED
        val (draftB, evB) = queuedDraftWithPhoto("submit_409_wrong_ref.jpg")
        server.enqueue(json(201, recordBody(117, clientRef = draftB.clientRef)))
        server.enqueue(json(201, evidenceBody(217, 117, evB.sha256)))
        server.enqueue(json(409, """{"error":"Conflict"}"""))
        server.enqueue(json(200, recordBody(117, "SUBMITTED", clientRef = "andr_someone_else")))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draftB.localId).syncStatus).isEqualTo("SYNC_FAILED")
    }

    @Test
    fun submit409_anotherUsersRecordOrMissingIdentityFields_neverMarksSynced() = runBlocking {
        // C-04 (CP-02.2): identity must be positively confirmed; another submitter or absent fields fail closed.
        val (draftC, evC) = queuedDraftWithPhoto("submit_409_other_user.jpg")
        server.enqueue(json(201, recordBody(119, clientRef = draftC.clientRef)))
        server.enqueue(json(201, evidenceBody(219, 119, evC.sha256)))
        server.enqueue(json(409, """{"error":"Record is SUBMITTED"}"""))
        server.enqueue(json(200, recordBody(119, "SUBMITTED", clientRef = draftC.clientRef, submittedBy = 99)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draftC.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(draftC.localId).syncStatus).isEqualTo("UPLOADED")

        val (draftD, evD) = queuedDraftWithPhoto("submit_409_missing_fields.jpg")
        server.enqueue(json(201, recordBody(120, clientRef = draftD.clientRef)))
        server.enqueue(json(201, evidenceBody(220, 120, evD.sha256)))
        server.enqueue(json(409, """{"error":"Record is SUBMITTED"}"""))
        server.enqueue(json(200, """{"record":{"id":120,"project_id":7,"status":"SUBMITTED","activity_date":"2026-12-04T00:00:00.000Z","area_ha":"5.50"}}"""))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draftD.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(draftD.localId).syncStatus).isEqualTo("UPLOADED")
    }

    @Test
    fun create409_listMatchWithoutSubmitter_isNotAdopted() = runBlocking {
        val (draft, _) = queuedDraftWithPhoto("create_409_no_submitter.jpg")
        server.enqueue(json(409, """{"error":"Duplicate client reference"}"""))
        server.enqueue(json(200, """{"records":[{"id":121,"project_id":7,"status":"DRAFT","activity_date":"2026-12-04T00:00:00.000Z","area_ha":"5.50","client_ref":"${draft.clientRef}"}],"pagination":{"page":1,"pageSize":25,"total":1,"totalPages":1}}"""))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(record(draft.localId).remoteId).isNull()
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(take().path).isEqualTo("/api/records")
        assertThat(take().path).startsWith("/api/records?")
        assertThat(server.requestCount).isEqualTo(2)
    }

    @Test
    fun retryFailed_keepsIntegrityRejectionsButRequeuesRetryableOnes() = runBlocking {
        // C-05 (CP-02.2): tampered evidence keeps its rejection reason and blocks submission after "Retry".
        val (tampered, tamperedEv) = queuedDraftWithPhoto("requeue_tampered.jpg")
        val bmp = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888).apply { eraseColor(android.graphics.Color.MAGENTA) }
        FileOutputStream(File(tamperedEv.filePath)).use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        bmp.recycle()
        server.enqueue(json(201, recordBody(122, clientRef = tampered.clientRef)))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(tampered.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(tampered.localId).scanStatus).isEqualTo("INTEGRITY_MISMATCH")

        val (retryable, retryableEv) = queuedDraftWithPhoto("requeue_retryable.jpg")
        server.enqueue(json(201, recordBody(123, clientRef = retryable.clientRef)))
        server.enqueue(json(422, """{"error":"Validation failed"}"""))
        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(retryable.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(evidence(retryable.localId).scanStatus).isEqualTo("HTTP_422")

        recordRepo.requeueFailed(ownerId)

        assertThat(evidence(tampered.localId).syncStatus).isEqualTo("REJECTED")
        assertThat(evidence(tampered.localId).scanStatus).isEqualTo("INTEGRITY_MISMATCH")
        assertThat(evidence(retryable.localId).syncStatus).isEqualTo("PENDING_UPLOAD")
        assertThat(evidence(retryable.localId).id).isEqualTo(retryableEv.id)

        // Next pass: the tampered record must fail again without any submit; the retryable one uploads and submits.
        server.enqueue(json(201, evidenceBody(223, 123, retryableEv.sha256)))
        server.enqueue(json(200, recordBody(123, "SUBMITTED", clientRef = retryable.clientRef)))
        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.success())
        assertThat(record(tampered.localId).syncStatus).isEqualTo("SYNC_FAILED")
        assertThat(record(retryable.localId).syncStatus).isEqualTo("SYNCED")
        val paths = (1..server.requestCount).map { take().path }
        assertThat(paths.none { it == "/api/records/122/submit" }).isTrue()
    }

    @Test
    fun submit409_lookup5xxRetriesAnd401BlocksAuthWithoutLosingEvidence() = runBlocking {
        val (draft, ev) = queuedDraftWithPhoto("submit_409_5xx_401.jpg")
        server.enqueue(json(201, recordBody(118, clientRef = draft.clientRef)))
        server.enqueue(json(201, evidenceBody(218, 118, ev.sha256)))
        server.enqueue(json(409, """{"error":"Record is SUBMITTED"}"""))
        server.enqueue(json(503, """{"error":"Database busy"}"""))

        assertThat(SyncWorker.syncPending(db, api, ownerId)).isEqualTo(ListenableWorker.Result.retry())
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")

        server.enqueue(json(409, """{"error":"Record is SUBMITTED"}"""))
        server.enqueue(json(401, expiredBody))
        val authOutcome = SyncWorker.syncPendingDetailed(db, api, ownerId)
        assertThat(authOutcome.authBlocked).isTrue()
        assertThat(record(draft.localId).syncStatus).isEqualTo("SYNCING")
        assertThat(evidence(draft.localId).syncStatus).isEqualTo("UPLOADED")
    }
}

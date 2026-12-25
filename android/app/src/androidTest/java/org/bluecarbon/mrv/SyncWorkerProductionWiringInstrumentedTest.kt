package org.bluecarbon.mrv

import android.content.Context
import android.graphics.Bitmap
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.bluecarbon.mrv.data.api.AuthInterceptor
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.SessionPinnedApiFactory
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.KeystoreCredentialStore
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.sync.SyncManager
import org.bluecarbon.mrv.sync.SyncWorker
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * CP-02.2 (C-08): exercises the production sync wiring rather than test copies:
 *  - [SyncWorker.runSessionScopedSync], the body of SyncWorker.doWork (session snapshot, owner scoping,
 *    job registration, 401 -> expireSession for that epoch);
 *  - [SessionPinnedApiFactory], the builder behind BlueCarbonApp.createSessionPinnedApiService;
 *  - [SyncManager.cancelAllSync] wired as AuthRepository.onSessionInvalidated exactly as in BlueCarbonApp,
 *    against a test WorkManager (queued unique work) and a running sync coroutine.
 */
@RunWith(AndroidJUnit4::class)
class SyncWorkerProductionWiringInstrumentedTest {

    private lateinit var context: Context
    private lateinit var db: AppDatabase
    private lateinit var server: MockWebServer
    private lateinit var authRepo: AuthRepository
    private lateinit var recordRepo: RecordRepository
    private lateinit var evidenceRepo: EvidenceRepository
    private val gson = Gson()
    private val prefsName = "sync_wiring_auth_test"
    private val tempFiles = mutableListOf<File>()
    private val responses = ArrayDeque<(RecordedRequest) -> MockResponse>()
    private val releaseCreate = CountDownLatch(1)

    private val workerAId = "10"
    private val workerAToken = "jwt-wiring-worker-A"
    private val workerBId = "11"
    private val workerBToken = "jwt-wiring-worker-B"

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteSharedPreferences(prefsName)
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).build()
        )

        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java).allowMainThreadQueries().build()

        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val next = synchronized(responses) { responses.removeFirstOrNull() }
                    ?: return MockResponse().setResponseCode(599).setBody("""{"error":"unexpected request"}""")
                return next(request)
            }
        }
        server.start()

        lateinit var repoRef: AuthRepository
        val uiApi = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .client(OkHttpClient.Builder().addInterceptor(AuthInterceptor(tokenProvider = { repoRef.getToken() })).build())
            .addConverterFactory(GsonConverterFactory.create(gson))
            .build()
            .create(MrvApiService::class.java)
        // Same invalidation hook as BlueCarbonApp.onCreate.
        authRepo = AuthRepository(
            KeystoreCredentialStore(context, prefsName = prefsName),
            uiApi,
            onSessionInvalidated = { SyncManager.cancelAllSync(context) }
        )
        repoRef = authRepo

        recordRepo = RecordRepository(db.recordDao(), gson) { authRepo.currentUserIdOrNull() }
        evidenceRepo = EvidenceRepository(db.evidenceDao(), db.recordDao()) { authRepo.currentUserIdOrNull() }

        runBlocking {
            db.projectDao().upsertProjects(
                listOf(
                    LocalProject(
                        id = "7", code = "BCP-0007", name = "Wiring Site", ecosystemType = "MANGROVE",
                        climateRegion = "TROPICAL_WET", boundaryGeoJson = null, status = "ACTIVE"
                    )
                )
            )
        }
    }

    @After
    fun tearDown() {
        releaseCreate.countDown()
        db.close()
        server.shutdown()
        context.deleteSharedPreferences(prefsName)
        tempFiles.forEach { it.delete() }
        runCatching { WorkManager.getInstance(context).cancelAllWork() }
    }

    private fun respond(code: Int, body: String) {
        synchronized(responses) { responses.addLast { MockResponse().setResponseCode(code).setBody(body) } }
    }

    private fun apiFactory(): (String, Long) -> MrvApiService = { userId, epoch ->
        SessionPinnedApiFactory.create(server.url("/").toString(), OkHttpClient(), gson, authRepo, userId, epoch)
    }

    private suspend fun signIn(id: String, token: String) {
        respond(200, """{"token":"$token","user":{"id":$id,"name":"Worker $id","email":"w$id@example.com","role":"FIELD_USER","organizationId":2}}""")
        assertThat(authRepo.login("w$id@example.com", "Strong-Pass-123").isSuccess).isTrue()
        server.takeRequest(5, TimeUnit.SECONDS) // consume the login request
    }

    private suspend fun queuedRecordWithPhoto(tag: String): LocalRecord {
        val rec = recordRepo.createDraft(
            projectId = "7", projectCode = "BCP-0007", activityDate = "2026-12-04", areaHa = 4.0,
            ecosystemType = "MANGROVE", measurements = mapOf("canopy_cover_pct" to 55), notes = "wiring $tag"
        )
        val photo = File(context.cacheDir, "wiring_$tag.jpg").also { tempFiles += it }
        val bmp = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888)
        FileOutputStream(photo).use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        bmp.recycle()
        evidenceRepo.attachEvidence(
            localRecordId = rec.localId, file = photo, captureDate = "2026-12-04",
            latitude = 16.9004, longitude = 82.2004, accuracyMeters = 4.0f
        )
        recordRepo.updateLocationIfMissing(rec.localId, 16.9004, 82.2004, 4.0f)
        recordRepo.queueForSync(rec.localId)
        return rec
    }

    private fun uniqueWorkStates(): List<WorkInfo.State> {
        val wm = WorkManager.getInstance(context)
        return listOf("mrv_offline_sync_work", "mrv_offline_sync_work_immediate")
            .flatMap { wm.getWorkInfosForUniqueWork(it).get() }
            .map { it.state }
    }

    @Test
    fun doWorkBody_syncsOnlySnapshotOwnersRecordsWithThatOwnersToken() = runBlocking {
        signIn(workerBId, workerBToken)
        val recB = queuedRecordWithPhoto("b")
        authRepo.logout()
        signIn(workerAId, workerAToken)
        val recA = queuedRecordWithPhoto("a")
        val evA = db.evidenceDao().getEvidenceListForRecordForOwner(recA.localId, workerAId).single()

        respond(201, """{"record":{"id":401,"project_id":7,"status":"DRAFT","activity_date":"2026-12-04","area_ha":4.0,"submitted_by":10,"client_ref":"${recA.clientRef}"}}""")
        respond(201, """{"evidence":{"id":501,"project_id":7,"record_id":401,"sha256":"${evA.sha256}","kind":"FIELD_PHOTO"}}""")
        respond(200, """{"record":{"id":401,"project_id":7,"status":"SUBMITTED","activity_date":"2026-12-04","area_ha":4.0,"submitted_by":10,"client_ref":"${recA.clientRef}"}}""")

        val result = SyncWorker.runSessionScopedSync(authRepo, db, apiFactory())

        assertThat(result).isEqualTo(ListenableWorker.Result.success())
        assertThat(server.requestCount).isEqualTo(2 + 3) // two logins + create/upload/submit for A only
        val sent = (1..3).map { server.takeRequest(5, TimeUnit.SECONDS)!! }
        assertThat(sent.map { it.path }).containsExactly("/api/records", "/api/evidence", "/api/records/401/submit").inOrder()
        sent.forEach { assertThat(it.getHeader("Authorization")).isEqualTo("Bearer $workerAToken") }
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNCED")
        assertThat(db.recordDao().getRecordById(recB.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")
    }

    @Test
    fun doWorkBody_401ExpiresThatSessionAndCancelsQueuedUniqueWork() = runBlocking {
        signIn(workerAId, workerAToken)
        val rec = queuedRecordWithPhoto("expired")
        SyncManager.schedulePeriodicSync(context)
        SyncManager.triggerImmediateSync(context)
        assertThat(uniqueWorkStates()).containsExactly(WorkInfo.State.ENQUEUED, WorkInfo.State.ENQUEUED)

        respond(401, """{"error":"Invalid or expired token"}""")
        // expireSession -> onSessionInvalidated -> cancelAllSync also cancels the pass's own registered job,
        // exactly as it cancels a running CoroutineWorker in production; so run it in its own coroutine.
        val pass = async(Dispatchers.IO) { SyncWorker.runSessionScopedSync(authRepo, db, apiFactory()) }
        withTimeout(10_000) { pass.join() }

        assertThat(server.requestCount).isEqualTo(2) // login + the create that got 401
        assertThat(authRepo.getActiveSession()).isNull()
        assertThat(authRepo.securityNotice.value).contains("session has expired")
        assertThat(uniqueWorkStates()).containsExactly(WorkInfo.State.CANCELLED, WorkInfo.State.CANCELLED)
        assertThat(db.recordDao().getRecordById(rec.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")
    }

    @Test
    fun doWorkBody_noSession_makesNoRequests() = runBlocking {
        val result = SyncWorker.runSessionScopedSync(authRepo, db, apiFactory())
        assertThat(result).isEqualTo(ListenableWorker.Result.success())
        assertThat(server.requestCount).isEqualTo(0)
    }

    @Test
    fun logoutDuringInFlightCreate_cancelsRunningPassAndQueuedWork_recordStaysQueued() = runBlocking {
        signIn(workerAId, workerAToken)
        val rec = queuedRecordWithPhoto("inflight")
        SyncManager.schedulePeriodicSync(context)

        val createReceived = CountDownLatch(1)
        synchronized(responses) {
            responses.addLast {
                createReceived.countDown()
                releaseCreate.await(10, TimeUnit.SECONDS)
                MockResponse().setResponseCode(201).setBody(
                    """{"record":{"id":402,"project_id":7,"status":"DRAFT","activity_date":"2026-12-04","area_ha":4.0,"submitted_by":10,"client_ref":"${rec.clientRef}"}}"""
                )
            }
        }

        val pass = async(Dispatchers.IO) { SyncWorker.runSessionScopedSync(authRepo, db, apiFactory()) }
        assertThat(createReceived.await(10, TimeUnit.SECONDS)).isTrue()

        authRepo.logout() // -> onSessionInvalidated -> SyncManager.cancelAllSync (running job + unique work)

        withTimeout(10_000) { pass.join() }
        assertThat(pass.isCancelled).isTrue()
        assertThat(uniqueWorkStates()).containsExactly(WorkInfo.State.CANCELLED)
        val after = db.recordDao().getRecordById(rec.localId)!!
        assertThat(after.syncStatus).isEqualTo("SYNC_PENDING")
        assertThat(after.remoteId).isNull()
        assertThat(server.requestCount).isEqualTo(2) // login + the abandoned create; nothing after logout
    }
}

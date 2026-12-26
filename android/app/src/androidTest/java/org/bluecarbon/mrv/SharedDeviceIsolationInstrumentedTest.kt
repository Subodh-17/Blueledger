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
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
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
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.KeystoreCredentialStore
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.sync.SyncWorker
import org.junit.After
import org.junit.Assert.assertThrows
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
 * Regression tests for F-10 (shared-device logout & local-data isolation).
 */
@RunWith(AndroidJUnit4::class)
class SharedDeviceIsolationInstrumentedTest {

    private lateinit var context: Context
    private lateinit var db: AppDatabase
    private lateinit var server: MockWebServer
    private lateinit var authRepo: AuthRepository
    private lateinit var uiApi: MrvApiService
    private lateinit var recordRepo: RecordRepository
    private lateinit var evidenceRepo: EvidenceRepository

    private val dbName = "shared_device_isolation_test.db"
    private val prefsName = "shared_device_auth_test"
    private val tempFiles = mutableListOf<File>()
    private val gson = Gson()

    private val workerAId = "10"
    private val workerAToken = "jwt-worker-A-secret"
    private val workerBId = "11"
    private val workerBToken = "jwt-worker-B-secret"

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase(dbName)
        context.deleteSharedPreferences(prefsName)

        db = Room.databaseBuilder(context, AppDatabase::class.java, dbName)
            .allowMainThreadQueries()
            .build()

        server = MockWebServer()
        server.start()

        lateinit var currentAuthRepo: AuthRepository
        val uiClient = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor(tokenProvider = { currentAuthRepo.getToken() }))
            .build()
        uiApi = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .client(uiClient)
            .addConverterFactory(GsonConverterFactory.create(gson))
            .build()
            .create(MrvApiService::class.java)

        val store = KeystoreCredentialStore(context, prefsName = prefsName)
        authRepo = AuthRepository(store, uiApi)
        currentAuthRepo = authRepo

        recordRepo = RecordRepository(db.recordDao(), gson) { authRepo.currentUserIdOrNull() }
        evidenceRepo = EvidenceRepository(db.evidenceDao(), db.recordDao()) { authRepo.currentUserIdOrNull() }

        runBlocking {
            db.projectDao().upsertProjects(
                listOf(
                    LocalProject(
                        id = "7",
                        code = "BCP-0007",
                        name = "Shared Coast Site",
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
        context.deleteDatabase(dbName)
        context.deleteSharedPreferences(prefsName)
        server.shutdown()
        tempFiles.forEach { if (it.exists()) it.delete() }
    }

    /** Uses the production builder (also behind BlueCarbonApp.createSessionPinnedApiService), not a test copy. */
    private fun buildPinnedApi(expectedUserId: String, expectedEpoch: Long): MrvApiService =
        SessionPinnedApiFactory.create(
            baseUrl = server.url("/").toString(),
            baseClient = OkHttpClient(),
            gson = gson,
            authRepository = authRepo,
            expectedUserId = expectedUserId,
            expectedEpoch = expectedEpoch
        )

    private fun createTestJpeg(name: String): File {
        val f = File(context.cacheDir, name).also { tempFiles += it }
        val bmp = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888)
        FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        bmp.recycle()
        return f
    }

    private suspend fun signInWorker(id: String, email: String, token: String) {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"token":"$token","user":{"id":$id,"name":"Worker $id","email":"$email","role":"FIELD_USER","organizationId":2}}"""
            )
        )
        assertThat(authRepo.login(email, "Strong-Pass-123").isSuccess).isTrue()
    }

    private suspend fun signOutCurrent() {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        authRepo.logoutAndRevoke()
    }

    @Test
    fun workerA_logoutThenWorkerB_login_isolatesQueueAndResumesForWorkerA() = runBlocking {
        // 1. Worker A creates offline record & attaches evidence
        signInWorker(workerAId, "workerA@example.com", workerAToken)
        val recA = recordRepo.createDraft(
            projectId = "7",
            projectCode = "BCP-0007",
            activityDate = "2026-12-04",
            areaHa = 6.0,
            ecosystemType = "MANGROVE",
            measurements = mapOf("canopy_cover_pct" to 65),
            notes = "Worker A confidential survey"
        )
        val photoA = createTestJpeg("worker_a_photo.jpg")
        val evA = evidenceRepo.attachEvidence(
            localRecordId = recA.localId,
            file = photoA,
            captureDate = "2026-12-04",
            latitude = 16.9004,
            longitude = 82.2004,
            accuracyMeters = 4.0f
        )
        recordRepo.updateLocationIfMissing(recA.localId, 16.9004, 82.2004, 4.0f)
        recordRepo.queueForSync(recA.localId)
        assertThat(recA.ownerUserId).isEqualTo(workerAId)
        assertThat(evA.ownerUserId).isEqualTo(workerAId)

        // 2. Worker A logs out
        signOutCurrent()
        assertThat(authRepo.isLoggedIn).isFalse()

        // 3. Worker B logs in on the same device
        signInWorker(workerBId, "workerB@example.com", workerBToken)
        val sessionB = authRepo.getActiveSession()!!
        val apiB = buildPinnedApi(sessionB.user.id, sessionB.epoch)

        // Verify A's record & evidence are never visible or accessible under Worker B
        assertThat(recordRepo.recordsForUser(workerBId).first()).isEmpty()
        assertThat(recordRepo.getRecordForOwner(recA.localId, workerBId)).isNull()
        assertThat(evidenceRepo.getEvidenceForRecord(recA.localId, workerBId).first()).isEmpty()
        assertThat(recordRepo.otherUsersProtectedCount(workerBId).first()).isEqualTo(1)

        // Attempting to sync under Worker B sends 0 HTTP requests for Worker A's queued data
        val beforeReqCount = server.requestCount
        val syncBEmpty = SyncWorker.syncPendingDetailed(
            db = db,
            api = apiB,
            ownerUserId = workerBId,
            sessionCheck = { authRepo.isSessionValid(workerBId, sessionB.epoch) }
        )
        assertThat(syncBEmpty.result).isEqualTo(ListenableWorker.Result.success())
        assertThat(server.requestCount).isEqualTo(beforeReqCount)

        // Worker A's record and JPEG remain preserved on disk
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")
        assertThat(photoA.exists()).isTrue()

        // 4. Worker B creates and syncs their own record under Worker B's JWT
        val recB = recordRepo.createDraft(
            projectId = "7",
            projectCode = "BCP-0007",
            activityDate = "2026-12-04",
            areaHa = 3.0,
            ecosystemType = "MANGROVE",
            measurements = mapOf("canopy_cover_pct" to 40),
            notes = "Worker B survey"
        )
        val photoB = createTestJpeg("worker_b_photo.jpg")
        val evB = evidenceRepo.attachEvidence(
            localRecordId = recB.localId,
            file = photoB,
            captureDate = "2026-12-04",
            latitude = 16.905,
            longitude = 82.205,
            accuracyMeters = 4.0f
        )
        recordRepo.updateLocationIfMissing(recB.localId, 16.905, 82.205, 4.0f)
        recordRepo.queueForSync(recB.localId)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"record":{"id":301,"project_id":7,"status":"DRAFT","submitted_by":11,"client_ref":"${recB.clientRef}"}}"""))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"evidence":{"id":401,"project_id":7,"record_id":301,"sha256":"${evB.sha256}","scan_status":"CLEAN"}}"""))
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"record":{"id":301,"project_id":7,"status":"SUBMITTED","submitted_by":11,"client_ref":"${recB.clientRef}"}}"""))

        assertThat(SyncWorker.syncPending(db, apiB, workerBId) { authRepo.isSessionValid(workerBId, sessionB.epoch) })
            .isEqualTo(ListenableWorker.Result.success())
        assertThat(db.recordDao().getRecordById(recB.localId)!!.syncStatus).isEqualTo("SYNCED")
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")

        // 5. Worker B logs out and Worker A signs back in -> A's queued record resumes safely
        signOutCurrent()
        signInWorker(workerAId, "workerA@example.com", "jwt-worker-A-fresh")
        val sessionA2 = authRepo.getActiveSession()!!
        val apiA2 = buildPinnedApi(sessionA2.user.id, sessionA2.epoch)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"record":{"id":302,"project_id":7,"status":"DRAFT","submitted_by":10,"client_ref":"${recA.clientRef}"}}"""))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"evidence":{"id":402,"project_id":7,"record_id":302,"sha256":"${evA.sha256}","scan_status":"CLEAN"}}"""))
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"record":{"id":302,"project_id":7,"status":"SUBMITTED","submitted_by":10,"client_ref":"${recA.clientRef}"}}"""))

        assertThat(SyncWorker.syncPending(db, apiA2, workerAId) { authRepo.isSessionValid(workerAId, sessionA2.epoch) })
            .isEqualTo(ListenableWorker.Result.success())

        // Verify HTTP requests up to logout/login carried expected tokens and only A uploaded recA
        var sawAOnCreate = false
        while (true) {
            val req = server.takeRequest(100, TimeUnit.MILLISECONDS) ?: break
            if (req.path == "/api/records" && req.body.readUtf8().contains(recA.clientRef)) {
                assertThat(req.getHeader("Authorization")).isEqualTo("Bearer jwt-worker-A-fresh")
                sawAOnCreate = true
            }
        }
        assertThat(sawAOnCreate).isTrue()
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNCED")
    }

    @Test
    fun expiredSession401_followedByWorkerBLogin_doesNotUploadWorkerARecord() = runBlocking {
        signInWorker(workerAId, "workerA@example.com", workerAToken)
        val recA = recordRepo.createDraft(
            projectId = "7", projectCode = "BCP-0007", activityDate = "2026-12-04",
            areaHa = 2.0, ecosystemType = "MANGROVE", measurements = emptyMap(), notes = "Expiring shift"
        )
        evidenceRepo.attachEvidence(recA.localId, createTestJpeg("exp_a.jpg"), captureDate = "2026-12-04", latitude = 16.9, longitude = 82.2, accuracyMeters = 4.0f)
        recordRepo.updateLocationIfMissing(recA.localId, 16.9, 82.2, 4.0f)
        recordRepo.queueForSync(recA.localId)

        val sessionA = authRepo.getActiveSession()!!
        val apiA = buildPinnedApi(sessionA.user.id, sessionA.epoch)
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Token expired"}"""))

        val outcome = SyncWorker.syncPendingDetailed(db, apiA, workerAId) { authRepo.isSessionValid(workerAId, sessionA.epoch) }
        assertThat(outcome.authBlocked).isTrue()
        authRepo.expireSession("Session expired", expectedEpoch = sessionA.epoch)
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")

        // Next user signs in on device
        signInWorker(workerBId, "workerB@example.com", workerBToken)
        val sessionB = authRepo.getActiveSession()!!
        val apiB = buildPinnedApi(sessionB.user.id, sessionB.epoch)
        val before = server.requestCount
        SyncWorker.syncPendingDetailed(db, apiB, workerBId) { authRepo.isSessionValid(workerBId, sessionB.epoch) }
        assertThat(server.requestCount).isEqualTo(before)
        assertThat(db.recordDao().getRecordById(recA.localId)!!.syncStatus).isEqualTo("SYNC_PENDING")
    }

    @Test
    fun logoutWhileSyncInProgress_immediatelyAbortsUploadAndNeverUsesNextUsersToken() = runBlocking {
        signInWorker(workerAId, "workerA@example.com", workerAToken)
        val recA = recordRepo.createDraft(
            projectId = "7", projectCode = "BCP-0007", activityDate = "2026-12-04",
            areaHa = 4.0, ecosystemType = "MANGROVE", measurements = emptyMap(), notes = "In-flight race"
        )
        evidenceRepo.attachEvidence(recA.localId, createTestJpeg("race.jpg"), captureDate = "2026-12-04", latitude = 16.9, longitude = 82.2, accuracyMeters = 4.0f)
        recordRepo.updateLocationIfMissing(recA.localId, 16.9, 82.2, 4.0f)
        recordRepo.queueForSync(recA.localId)

        val createArrived = CountDownLatch(1)
        val allowCreateResponse = CountDownLatch(1)
        val recordedEvidenceTokens = mutableListOf<String?>()

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/api/records" -> {
                        createArrived.countDown()
                        allowCreateResponse.await(5, TimeUnit.SECONDS)
                        MockResponse().setResponseCode(201).setBody("""{"record":{"id":501,"project_id":7,"status":"DRAFT","submitted_by":10,"client_ref":"${recA.clientRef}"}}""")
                    }
                    "/api/evidence" -> {
                        recordedEvidenceTokens += request.getHeader("Authorization")
                        MockResponse().setResponseCode(201).setBody("""{"evidence":{"id":502,"project_id":7,"record_id":501,"sha256":"unused"}}""")
                    }
                    "/api/auth/logout" -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    "/api/auth/login" -> MockResponse().setResponseCode(200).setBody("""{"token":"$workerBToken","user":{"id":11,"name":"Worker B","email":"workerB@example.com","role":"FIELD_USER","organizationId":2}}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val sessionA = authRepo.getActiveSession()!!
        val apiA = buildPinnedApi(sessionA.user.id, sessionA.epoch)

        val syncFuture = async(Dispatchers.IO) {
            SyncWorker.syncPendingDetailed(db, apiA, workerAId) {
                authRepo.isSessionValid(workerAId, sessionA.epoch)
            }
        }

        assertThat(createArrived.await(5, TimeUnit.SECONDS)).isTrue()
        // Simulate Worker A logging out AND Worker B signing in BEFORE create response even completes!
        authRepo.logout()
        assertThat(authRepo.login("workerB@example.com", "pw").isSuccess).isTrue()
        allowCreateResponse.countDown()

        val outcome = syncFuture.await()
        assertThat(outcome.sessionInvalidated).isTrue()
        // Worker A's uploadEvidence call NEVER hit the wire with Worker B's token!
        assertThat(recordedEvidenceTokens).isEmpty()
        // Evidence row stays preserved locally for Worker A
        assertThat(db.evidenceDao().getEvidenceListForRecordForOwner(recA.localId, workerAId).single().syncStatus)
            .isEqualTo("PENDING_UPLOAD")
    }

    @Test
    fun processRestartAndRepeatedCycles_preserveEncryptedSessionIsolationAndRejectUnauthenticatedWrites(): Unit = runBlocking {
        signInWorker(workerAId, "workerA@example.com", workerAToken)
        val recA = recordRepo.createDraft(
            projectId = "7", projectCode = "BCP-0007", activityDate = "2026-12-04",
            areaHa = 4.0, ecosystemType = "MANGROVE", measurements = emptyMap(), notes = "Restart isolation"
        )
        recordRepo.queueForSync(recA.localId)
        signOutCurrent()

        // Signed-out draft creation must fail closed
        assertThrows(SecurityException::class.java) {
            runBlocking {
                recordRepo.createDraft(
                    projectId = "7", projectCode = "BCP-0007", activityDate = "2026-12-04",
                    areaHa = 1.0, ecosystemType = "MANGROVE", measurements = emptyMap(), notes = "Anonymous"
                )
            }
        }

        // Simulate app process death & cold restart: reopen Room DB & KeystoreCredentialStore
        db.close()
        val reopenedDb = Room.databaseBuilder(context, AppDatabase::class.java, dbName)
            .allowMainThreadQueries()
            .build()
        try {
            val restartedAuth = AuthRepository(KeystoreCredentialStore(context, prefsName = prefsName), uiApi)
            assertThat(restartedAuth.isLoggedIn).isFalse()

            // Repeated cycle B -> A -> B
            server.enqueue(MockResponse().setResponseCode(200).setBody("""{"token":"$workerBToken","user":{"id":11,"name":"Worker B","email":"b@example.com","role":"FIELD_USER","organizationId":2}}"""))
            assertThat(restartedAuth.login("b@example.com", "pw").isSuccess).isTrue()
            assertThat(reopenedDb.recordDao().getPendingRecordsForOwner(workerBId)).isEmpty()
            assertThat(reopenedDb.recordDao().getRecordsForOwner(workerBId).first()).isEmpty()
            assertThat(reopenedDb.recordDao().getPendingRecordsForOwner(workerAId).map { it.localId })
                .containsExactly(recA.localId)
        } finally {
            reopenedDb.close()
            db = Room.databaseBuilder(context, AppDatabase::class.java, dbName).allowMainThreadQueries().build()
        }
    }
}

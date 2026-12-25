package org.bluecarbon.mrv

import android.content.Context
import android.database.sqlite.SQLiteConstraintException
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.repository.ProjectRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.junit.After
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

/**
 * Regression for F-01: refreshing projects must never cascade-delete unsynced local records or evidence.
 */
@RunWith(AndroidJUnit4::class)
class LocalDataPreservationInstrumentedTest {

    private lateinit var context: Context
    private lateinit var db: AppDatabase
    private lateinit var server: MockWebServer
    private lateinit var projectRepo: ProjectRepository
    private lateinit var recordRepo: RecordRepository
    private val ownerId = "3"

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        server = MockWebServer()
        server.start()
        val api = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(MrvApiService::class.java)
        projectRepo = ProjectRepository(db.projectDao(), api, Gson()) { ownerId }
        recordRepo = RecordRepository(db.recordDao(), Gson()) { ownerId }
    }

    @After
    fun tearDown() {
        db.close()
        server.shutdown()
    }

    private fun projectsBody(name: String) = """
        {"projects":[{"id":7,"code":"BCP-0007","name":"$name","ecosystem_type":"MANGROVE","climate_region":"TROPICAL_WET",
        "boundary_geojson":null,"status":"ACTIVE","organization_id":2,"start_date":"2026-01-01T00:00:00.000Z"}],
        "pagination":{"page":1,"pageSize":25,"total":1,"totalPages":1,"sort":"name","dir":"asc"}}
    """.trimIndent()

    private suspend fun seedUnsyncedFieldData(): Pair<String, String> {
        val draft = recordRepo.createDraft(
            projectId = "7",
            projectCode = "BCP-0007",
            activityDate = "2026-12-04",
            areaHa = 4.0,
            ecosystemType = "MANGROVE",
            measurements = mapOf("canopy_cover_pct" to 55),
            notes = "Unsynced survey"
        )
        recordRepo.queueForSync(draft.localId)
        val evidenceId = "ev-unsynced-1"
        db.evidenceDao().insertEvidence(
            LocalEvidence(
                id = evidenceId,
                localRecordId = draft.localId,
                ownerUserId = ownerId,
                filePath = "/data/evidence/field_photo_1.jpg",
                fileName = "field_photo_1.jpg",
                mimeType = "image/jpeg",
                sha256 = "a".repeat(64),
                kind = "FIELD_PHOTO",
                latitude = 16.9,
                longitude = 82.2,
                accuracyMeters = 4.0f,
                captureDate = "2026-12-04",
                syncStatus = "PENDING_UPLOAD"
            )
        )
        return draft.localId to evidenceId
    }

    @Test
    fun refreshProjects_fromServer_keepsUnsyncedRecordsAndEvidence(): Unit = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setBody(projectsBody("Godavari Delta")))
        assertThat(projectRepo.refreshProjects().isSuccess).isTrue()

        val (localId, evidenceId) = seedUnsyncedFieldData()

        // The user taps Refresh again; the server returns the same project with an updated name.
        server.enqueue(MockResponse().setResponseCode(200).setBody(projectsBody("Godavari Delta (renamed)")))
        assertThat(projectRepo.refreshProjects().isSuccess).isTrue()

        val record = db.recordDao().getRecordById(localId)
        assertThat(record).isNotNull()
        assertThat(record!!.syncStatus).isEqualTo("SYNC_PENDING")
        val evidence = db.evidenceDao().getEvidenceListForRecord(localId)
        assertThat(evidence.map { it.id }).containsExactly(evidenceId)
        assertThat(evidence.single().syncStatus).isEqualTo("PENDING_UPLOAD")

        assertThat(db.projectDao().getProjectById("7")!!.name).isEqualTo("Godavari Delta (renamed)")
        assertThat(projectRepo.projectsForUser(ownerId).first().map { it.name })
            .containsExactly("Godavari Delta (renamed)")
    }

    @Test
    fun upsertProjects_addsNewProjectsAndKeepsChildrenOfExistingOnes() = runBlocking {
        db.projectDao().upsertProjects(listOf(project("7", "Godavari Delta")))
        val (localId, _) = seedUnsyncedFieldData()

        db.projectDao().upsertProjects(listOf(project("7", "Godavari Delta v2"), project("8", "Pichavaram")))

        assertThat(db.recordDao().getRecordById(localId)).isNotNull()
        assertThat(db.evidenceDao().getEvidenceListForRecord(localId)).hasSize(1)
        assertThat(db.projectDao().getProjectById("8")).isNotNull()
    }

    @Test
    fun insertRecord_withExistingId_failsInsteadOfReplacingAndDroppingEvidence() = runBlocking {
        db.projectDao().upsertProjects(listOf(project("7", "Godavari Delta")))
        val (localId, _) = seedUnsyncedFieldData()
        val existing = db.recordDao().getRecordById(localId)!!

        assertThrows(SQLiteConstraintException::class.java) {
            runBlocking { db.recordDao().insertRecord(existing.copy(notes = "overwrite attempt")) }
        }
        assertThat(db.evidenceDao().getEvidenceListForRecord(localId)).hasSize(1)
        assertThat(db.recordDao().getRecordById(localId)!!.notes).isEqualTo("Unsynced survey")
    }

    private fun project(id: String, name: String) = LocalProject(
        id = id,
        code = "BCP-000$id",
        name = name,
        ecosystemType = "MANGROVE",
        climateRegion = "TROPICAL_WET",
        boundaryGeoJson = null,
        status = "ACTIVE"
    )
}

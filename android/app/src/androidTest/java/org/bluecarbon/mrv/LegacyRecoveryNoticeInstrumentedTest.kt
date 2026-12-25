package org.bluecarbon.mrv

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import org.bluecarbon.mrv.data.repository.ProjectRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.ui.screens.LEGACY_RECOVERY_NOTICE_TAG
import org.bluecarbon.mrv.ui.screens.ProjectListScreen
import org.bluecarbon.mrv.ui.screens.SyncStatusScreen
import org.bluecarbon.mrv.ui.theme.BlueCarbonMRVTheme
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

/**
 * C-03 (CP-02.2): pre-v3 ownerless rows stay quarantined (never listed or synced under the signed-in user),
 * but are counted and announced so field data is not stranded silently.
 */
@RunWith(AndroidJUnit4::class)
class LegacyRecoveryNoticeInstrumentedTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var db: AppDatabase
    private lateinit var recordRepo: RecordRepository
    private val signedInUser = "3"

    @Before
    fun setUp() {
        db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), AppDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        recordRepo = RecordRepository(db.recordDao(), Gson()) { signedInUser }
        runBlocking {
            db.projectDao().upsertProjects(
                listOf(
                    LocalProject(
                        id = "7", code = "BCP-0007", name = "Legacy Site", ecosystemType = "MANGROVE",
                        climateRegion = "TROPICAL_WET", boundaryGeoJson = null, status = "ACTIVE"
                    )
                )
            )
        }
    }

    @After
    fun tearDown() {
        db.close()
    }

    private fun record(localId: String, owner: String, status: String) = LocalRecord(
        localId = localId, ownerUserId = owner, clientRef = "andr_$localId", projectId = "7", projectCode = "BCP-0007",
        activityDate = "2026-10-01", areaHa = 2.0, ecosystemType = "MANGROVE", methodologyVersion = "IPCC-WS2013-T1-v1",
        measurementsJson = "{}", notes = "confidential $localId", syncStatus = status
    )

    private fun evidence(id: String, recordId: String, owner: String, status: String) = LocalEvidence(
        id = id, localRecordId = recordId, ownerUserId = owner, filePath = "/nonexistent/$id.jpg", fileName = "$id.jpg",
        mimeType = "image/jpeg", sha256 = "a".repeat(64), kind = "FIELD_PHOTO", latitude = 16.9, longitude = 82.2,
        accuracyMeters = 4f, captureDate = "2026-10-01", syncStatus = status
    )

    private fun seedLegacyAndOwnedData() = runBlocking {
        db.recordDao().insertRecord(record("legacy-draft", "", "LOCAL_DRAFT"))
        db.recordDao().insertRecord(record("legacy-failed", "", "SYNC_FAILED"))
        db.recordDao().insertRecord(record("legacy-synced", "", "SYNCED"))
        db.recordDao().insertRecord(record("owned-pending", signedInUser, "SYNC_PENDING"))
        db.recordDao().insertRecord(record("other-user", "11", "SYNC_PENDING"))
        db.evidenceDao().insertEvidence(evidence("ev-legacy-1", "legacy-failed", "", "PENDING_UPLOAD"))
        db.evidenceDao().insertEvidence(evidence("ev-legacy-2", "legacy-failed", "", "REJECTED"))
        db.evidenceDao().insertEvidence(evidence("ev-legacy-3", "legacy-synced", "", "UPLOADED"))
        db.evidenceDao().insertEvidence(evidence("ev-owned", "owned-pending", signedInUser, "PENDING_UPLOAD"))
    }

    @Test
    fun counts_includeOnlyUnsyncedOwnerlessRowsAndPhotos() = runBlocking<Unit> {
        seedLegacyAndOwnedData()
        assertThat(recordRepo.legacyRecoveryCounts().first()).isEqualTo(LegacyRecoveryCounts(records = 2, photos = 2))
        // Still quarantined: not listed or queued for the signed-in user.
        assertThat(recordRepo.recordsForUser(signedInUser).first().map { it.localId }).containsExactly("owned-pending")
        assertThat(db.recordDao().getPendingRecordsForOwner(signedInUser).map { it.localId }).containsExactly("owned-pending")
    }

    @Test
    fun syncQueue_showsRecoveryNoticeWithCountsButNotLegacyContent() {
        seedLegacyAndOwnedData()
        composeRule.setContent {
            BlueCarbonMRVTheme {
                SyncStatusScreen(ownerUserId = signedInUser, recordRepo = recordRepo, onNavigateBack = {})
            }
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTagExists(LEGACY_RECOVERY_NOTICE_TAG)
        }
        composeRule.onNodeWithText("Recovery needed: 2 unsynced records and 2 photos from before the app update")
            .assertIsDisplayed()
        composeRule.onNodeWithText("Contact your administrator to recover it.", substring = true).assertIsDisplayed()
        composeRule.onNodeWithText("My Local Monitoring Records (1)").assertIsDisplayed()
        composeRule.onNodeWithText("confidential legacy-failed", substring = true).assertDoesNotExist()
    }

    @Test
    fun syncQueue_withoutLegacyData_showsNoNotice() {
        runBlocking {
            db.recordDao().insertRecord(record("owned-only", signedInUser, "SYNC_PENDING"))
            db.recordDao().insertRecord(record("legacy-done", "", "SYNCED"))
        }
        composeRule.setContent {
            BlueCarbonMRVTheme {
                SyncStatusScreen(ownerUserId = signedInUser, recordRepo = recordRepo, onNavigateBack = {})
            }
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodes(androidx.compose.ui.test.hasText("My Local Monitoring Records (1)"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(LEGACY_RECOVERY_NOTICE_TAG).assertDoesNotExist()
    }

    @Test
    fun projectList_showsNoticeAndOpensSyncQueue() {
        val api = Retrofit.Builder().baseUrl("http://127.0.0.1:9/")
            .addConverterFactory(GsonConverterFactory.create()).build().create(MrvApiService::class.java)
        val projectRepo = ProjectRepository(db.projectDao(), api, Gson()) { signedInUser }
        var openedQueue = 0
        composeRule.setContent {
            BlueCarbonMRVTheme {
                ProjectListScreen(
                    ownerUserId = signedInUser,
                    projectRepo = projectRepo,
                    onProjectSelected = { _, _ -> },
                    onViewSyncQueue = { openedQueue++ },
                    legacyRecovery = LegacyRecoveryCounts(records = 1, photos = 0)
                )
            }
        }
        composeRule.onNodeWithText("Recovery needed: 1 unsynced record from before the app update").assertIsDisplayed()
        composeRule.onNodeWithText("View sync queue").performClick()
        assertThat(openedQueue).isEqualTo(1)
    }

    private fun androidx.compose.ui.test.junit4.AndroidComposeTestRule<*, *>.onAllNodesWithTagExists(tag: String): Boolean =
        onAllNodes(androidx.compose.ui.test.hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()
}

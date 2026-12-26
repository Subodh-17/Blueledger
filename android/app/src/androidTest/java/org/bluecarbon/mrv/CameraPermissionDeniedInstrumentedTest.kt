package org.bluecarbon.mrv

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.gson.Gson
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.ui.screens.EvidenceCaptureScreen
import org.bluecarbon.mrv.ui.theme.BlueCarbonMRVTheme
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CameraPermissionDeniedInstrumentedTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private lateinit var db: AppDatabase

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun missingPermissions_rendersRemediationAndSettingsButtonWithoutCrashOrSync() {
        val recordRepo = RecordRepository(db.recordDao(), Gson()) { "3" }
        val evidenceRepo = EvidenceRepository(db.evidenceDao(), db.recordDao()) { "3" }

        composeRule.setContent {
            BlueCarbonMRVTheme {
                EvidenceCaptureScreen(
                    localRecordId = "nonexistent-local",
                    ownerUserId = "3",
                    recordRepo = recordRepo,
                    evidenceRepo = evidenceRepo,
                    onNavigateBack = {},
                    onQueueForSync = {},
                    autoRequestPermissions = false,
                    permissionChecker = { false }
                )
            }
        }

        composeRule.waitUntil(timeoutMillis = 10_000) {
            composeRule.onAllNodesWithText("Permissions Required").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Open Settings").assertExists()
        composeRule.onNodeWithText("Grant Camera & Location Permissions").assertExists()
        composeRule.onNodeWithText("Queue Record for Server Sync").assertIsNotEnabled()
    }
}

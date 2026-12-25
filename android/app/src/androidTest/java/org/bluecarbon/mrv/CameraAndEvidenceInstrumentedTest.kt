package org.bluecarbon.mrv

import android.Manifest
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.exifinterface.media.ExifInterface
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.rule.GrantPermissionRule
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.runBlocking
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.ui.screens.EvidenceCaptureScreen
import org.bluecarbon.mrv.ui.theme.BlueCarbonMRVTheme
import org.bluecarbon.mrv.util.GpsReading
import org.bluecarbon.mrv.util.ImageEvidenceHelper
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream

@RunWith(AndroidJUnit4::class)
class CameraAndEvidenceInstrumentedTest {

    @get:Rule(order = 0)
    val permissionRule: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.CAMERA,
        Manifest.permission.ACCESS_FINE_LOCATION,
        Manifest.permission.ACCESS_COARSE_LOCATION
    )

    @get:Rule(order = 1)
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private lateinit var db: AppDatabase
    private lateinit var recordRepo: RecordRepository
    private lateinit var evidenceRepo: EvidenceRepository
    private val tempFiles = mutableListOf<File>()
    private val ownerId = "3"

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        cleanUserEvidenceDir()
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        recordRepo = RecordRepository(db.recordDao(), Gson()) { ownerId }
        evidenceRepo = EvidenceRepository(db.evidenceDao(), db.recordDao()) { ownerId }
    }

    @After
    fun tearDown() {
        db.close()
        tempFiles.forEach { if (it.exists()) it.delete() }
        cleanUserEvidenceDir()
    }

    private fun cleanUserEvidenceDir() {
        File(context.filesDir, "evidence/user_$ownerId").deleteRecursively()
        context.cacheDir.listFiles { f -> f.name.startsWith("raw_capture_") }?.forEach { it.delete() }
    }

    private fun freshGps() = GpsReading(
        latitude = 16.9004,
        longitude = 82.2004,
        accuracyMeters = 4.0f,
        isMock = false,
        timestamp = System.currentTimeMillis(),
        ageMillis = 500L,
        hasAccuracy = true
    )

    private suspend fun createDraft(notes: String): String {
        db.projectDao().upsertProjects(
            listOf(
                LocalProject(
                    id = "7",
                    code = "BCP-0007",
                    name = "Godavari Mangrove Plot",
                    ecosystemType = "MANGROVE",
                    climateRegion = "TROPICAL",
                    boundaryGeoJson = null,
                    status = "ACTIVE"
                )
            )
        )
        return recordRepo.createDraft(
            projectId = "7",
            projectCode = "BCP-0007",
            activityType = "MONITORING_SURVEY",
            activityDate = "2026-12-04",
            areaHa = 12.5,
            ecosystemType = "MANGROVE",
            measurements = mapOf("canopy_cover_pct" to 55),
            notes = notes,
            ownerUserId = ownerId
        ).localId
    }

    @Test
    fun processCapturedJpeg_handlesLarge12MpWithExifRotationAndSizeLimit() {
        val rawFile = File(context.cacheDir, "raw_large_4000x3000.jpg").also { tempFiles += it }
        val processedFile = File(context.cacheDir, "processed_12mp.jpg").also { tempFiles += it }

        val largeBitmap = Bitmap.createBitmap(4000, 3000, Bitmap.Config.ARGB_8888)
        largeBitmap.eraseColor(Color.rgb(24, 118, 92))
        FileOutputStream(rawFile).use { fos ->
            largeBitmap.compress(Bitmap.CompressFormat.JPEG, 92, fos)
        }
        largeBitmap.recycle()

        // Tag EXIF 90-degree rotation to verify orientation handling + bounds enforcement
        ExifInterface(rawFile.absolutePath).apply {
            setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_ROTATE_90.toString())
            saveAttributes()
        }

        val ts = 1_764_000_000_000L
        val processed = ImageEvidenceHelper.processCapturedJpeg(
            sourceFile = rawFile,
            targetFile = processedFile,
            gpsReading = freshGps().copy(timestamp = ts),
            capturedAtMillis = ts
        )

        assertThat(processed.width).isAtMost(ImageEvidenceHelper.MAX_DIMENSION_PX)
        assertThat(processed.height).isAtMost(ImageEvidenceHelper.MAX_DIMENSION_PX)
        assertThat(processed.sizeBytes).isAtMost(ImageEvidenceHelper.MAX_IMAGE_BYTES.toLong())
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(processedFile)).isTrue()
        assertThat(processed.sha256).hasLength(64)

        val exif = ExifInterface(processedFile.absolutePath)
        val latLong = exif.latLong
        assertThat(latLong).isNotNull()
        assertThat(latLong!![0]).isWithin(0.0005).of(16.9004)
        assertThat(latLong[1]).isWithin(0.0005).of(82.2004)
        assertThat(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL)).isNotNull()
        assertThat(exif.getAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL)).isNotNull()
    }

    @Test
    fun evidenceRepository_rejectsOversizeInvalidGpsAndZeroAccuracy() = runBlocking {
        val draftId = createDraft("Validation check")

        val oversize = File(context.cacheDir, "oversize_test.jpg").also { tempFiles += it }
        oversize.writeBytes(ByteArray(ImageEvidenceHelper.MAX_IMAGE_BYTES + 128))
        var rejectedOversize = false
        try {
            evidenceRepo.attachEvidence(draftId, oversize, captureDate = "2026-12-04", latitude = 16.9004, longitude = 82.2004, accuracyMeters = 4.0f)
        } catch (_: IllegalArgumentException) {
            rejectedOversize = true
        }
        assertThat(rejectedOversize).isTrue()

        val smallValid = File(context.cacheDir, "valid_small.jpg").also { tempFiles += it }
        val bmp = Bitmap.createBitmap(320, 240, Bitmap.Config.ARGB_8888)
        FileOutputStream(smallValid).use { bmp.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        bmp.recycle()

        var rejectedBadGps = false
        try {
            evidenceRepo.attachEvidence(draftId, smallValid, captureDate = "2026-12-04", latitude = 120.0, longitude = 82.2004, accuracyMeters = 4.0f)
        } catch (_: IllegalArgumentException) {
            rejectedBadGps = true
        }
        assertThat(rejectedBadGps).isTrue()

        var rejectedZeroAccuracy = false
        try {
            evidenceRepo.attachEvidence(draftId, smallValid, captureDate = "2026-12-04", latitude = 16.9004, longitude = 82.2004, accuracyMeters = 0f)
        } catch (_: IllegalArgumentException) {
            rejectedZeroAccuracy = true
        }
        assertThat(rejectedZeroAccuracy).isTrue()

        val attached = evidenceRepo.attachEvidence(draftId, smallValid, captureDate = "2026-12-04", latitude = 16.9004, longitude = 82.2004, accuracyMeters = 4.0f)
        assertThat(attached.ownerUserId).isEqualTo(ownerId)
        assertThat(attached.syncStatus).isEqualTo("PENDING_UPLOAD")
    }

    @Test
    fun realCameraXCapture_producesExifJpeg_retakeDeletes_confirmDeduplicates_andFailurePreservesExisting() {
        val draftId = runBlocking { createDraft("Real CameraX capture regression") }
        var shouldFailNextCapture = false

        composeRule.setContent {
            BlueCarbonMRVTheme {
                EvidenceCaptureScreen(
                    localRecordId = draftId,
                    ownerUserId = ownerId,
                    recordRepo = recordRepo,
                    evidenceRepo = evidenceRepo,
                    onNavigateBack = {},
                    onQueueForSync = {},
                    gpsProvider = {
                        if (shouldFailNextCapture) throw IllegalStateException("GPS accuracy too low (±40m)")
                        freshGps()
                    }
                )
            }
        }

        // Wait for CameraX Preview + ImageCapture to bind on emulator virtualscene camera
        composeRule.waitUntil(timeoutMillis = 15_000) {
            composeRule.onAllNodes(hasText("Capture Geotagged Photo") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Queue Record for Server Sync").assertIsNotEnabled()

        // 1. Trigger REAL CameraX ImageCapture.takePicture()
        composeRule.onNodeWithText("Capture Geotagged Photo").performClick()
        composeRule.waitUntil(timeoutMillis = 15_000) {
            composeRule.onAllNodesWithText("Confirm Captured Evidence").fetchSemanticsNodes().isNotEmpty()
        }

        val evidenceDir = File(context.filesDir, "evidence/user_$ownerId")
        val capturedFiles = evidenceDir.listFiles()?.toList().orEmpty()
        assertThat(capturedFiles).hasSize(1)
        val capturedJpeg = capturedFiles.single()
        assertThat(capturedJpeg.length()).isGreaterThan(0L)
        assertThat(capturedJpeg.length()).isAtMost(ImageEvidenceHelper.MAX_IMAGE_BYTES.toLong())
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(capturedJpeg)).isTrue()

        val exif = ExifInterface(capturedJpeg.absolutePath)
        assertThat(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL)).isNotNull()
        assertThat(exif.latLong!![0]).isWithin(0.0005).of(16.9004)
        // Raw temp in cacheDir must already be cleaned up
        val strayTemps = context.cacheDir.listFiles { f -> f.name.startsWith("raw_capture_") }?.toList().orEmpty()
        assertThat(strayTemps).isEmpty()

        // 2. Tap Retake -> file on disk must be deleted and nothing queued
        composeRule.onNodeWithText("Retake").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000) {
            composeRule.onAllNodes(hasText("Capture Geotagged Photo") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        assertThat(capturedJpeg.exists()).isFalse()
        assertThat(runBlocking { db.evidenceDao().getEvidenceListForRecordForOwner(draftId, ownerId) }).isEmpty()

        // 3. Re-capture and Confirm & Attach -> verify single attachment
        composeRule.onNodeWithText("Capture Geotagged Photo").performClick()
        composeRule.waitUntil(timeoutMillis = 15_000) {
            composeRule.onAllNodesWithText("Confirm & Attach").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Confirm & Attach").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000) {
            composeRule.onAllNodesWithText("Plot Evidence Items (1)").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Queue Record for Server Sync").assertIsEnabled()

        val confirmedList = runBlocking { db.evidenceDao().getEvidenceListForRecordForOwner(draftId, ownerId) }
        assertThat(confirmedList).hasSize(1)

        // 4. Subsequent capture failure preserves existing attached evidence and leaves no temp files
        shouldFailNextCapture = true
        composeRule.onNodeWithText("Capture Geotagged Photo").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000) {
            composeRule.onAllNodesWithText("GPS accuracy too low (±40m)").fetchSemanticsNodes().isNotEmpty()
        }
        assertThat(runBlocking { db.evidenceDao().getEvidenceListForRecordForOwner(draftId, ownerId) }).hasSize(1)
        assertThat(context.cacheDir.listFiles { f -> f.name.startsWith("raw_capture_") }?.toList().orEmpty()).isEmpty()
    }
}

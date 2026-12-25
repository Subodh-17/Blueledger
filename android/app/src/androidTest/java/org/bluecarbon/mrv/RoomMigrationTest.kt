package org.bluecarbon.mrv

import android.content.Context
import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.data.db.UserProjectCrossRef
import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomMigrationTest {

    private lateinit var context: Context
    private val dbV1Name = "migration_test_v1_v3.db"
    private val dbV2Name = "migration_test_v2_v3.db"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        AppDatabase::class.java
    )

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase(dbV1Name)
        context.deleteDatabase(dbV2Name)
    }

    @After
    fun tearDown() {
        context.deleteDatabase(dbV1Name)
        context.deleteDatabase(dbV2Name)
    }

    private fun createVersion1Database(): SupportSQLiteDatabase {
        val config = SupportSQLiteOpenHelper.Configuration.builder(context)
            .name(dbV1Name)
            .callback(object : SupportSQLiteOpenHelper.Callback(1) {
                override fun onCreate(db: SupportSQLiteDatabase) {
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS `local_projects` (
                            `id` TEXT NOT NULL, `code` TEXT NOT NULL, `name` TEXT NOT NULL,
                            `ecosystemType` TEXT NOT NULL, `climateRegion` TEXT, `boundaryGeoJson` TEXT,
                            `status` TEXT NOT NULL, `cachedAt` INTEGER NOT NULL, PRIMARY KEY(`id`)
                        )
                        """.trimIndent()
                    )
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS `local_records` (
                            `localId` TEXT NOT NULL, `remoteId` TEXT, `projectId` TEXT NOT NULL,
                            `projectCode` TEXT NOT NULL, `activityDate` TEXT NOT NULL, `areaHa` REAL NOT NULL,
                            `ecosystemType` TEXT NOT NULL, `methodologyVersion` TEXT NOT NULL,
                            `measurementsJson` TEXT NOT NULL, `notes` TEXT, `syncStatus` TEXT NOT NULL,
                            `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL,
                            PRIMARY KEY(`localId`),
                            FOREIGN KEY(`projectId`) REFERENCES `local_projects`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE
                        )
                        """.trimIndent()
                    )
                    db.execSQL("CREATE INDEX IF NOT EXISTS `index_local_records_projectId` ON `local_records` (`projectId`)")
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS `local_evidence_queue` (
                            `id` TEXT NOT NULL, `localRecordId` TEXT NOT NULL, `filePath` TEXT NOT NULL,
                            `fileName` TEXT NOT NULL, `mimeType` TEXT NOT NULL, `sha256` TEXT NOT NULL,
                            `kind` TEXT NOT NULL, `latitude` REAL NOT NULL, `longitude` REAL NOT NULL,
                            `accuracyMeters` REAL NOT NULL, `captureDate` TEXT NOT NULL, `syncStatus` TEXT NOT NULL,
                            `remoteEvidenceId` TEXT, `ipfsCid` TEXT, `scanStatus` TEXT,
                            `retryCount` INTEGER NOT NULL, `lastError` TEXT, `createdAt` INTEGER NOT NULL,
                            PRIMARY KEY(`id`),
                            FOREIGN KEY(`localRecordId`) REFERENCES `local_records`(`localId`) ON UPDATE NO ACTION ON DELETE CASCADE
                        )
                        """.trimIndent()
                    )
                    db.execSQL("CREATE INDEX IF NOT EXISTS `index_local_evidence_queue_localRecordId` ON `local_evidence_queue` (`localRecordId`)")
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS `sync_transactions` (
                            `idempotencyKey` TEXT NOT NULL, `operationType` TEXT NOT NULL,
                            `payloadHash` TEXT NOT NULL, `syncedAt` INTEGER NOT NULL,
                            PRIMARY KEY(`idempotencyKey`)
                        )
                        """.trimIndent()
                    )
                }

                override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
            })
            .build()

        return FrameworkSQLiteOpenHelperFactory().create(config).writableDatabase
    }

    @Test
    fun migrate1To3_preservesRecordsSyncStateRemoteIdsEvidenceAndQuarantinesUnownedLegacyRows() = runBlocking {
        val v1 = createVersion1Database()
        v1.execSQL(
            "INSERT INTO local_projects VALUES ('10', 'BCP-0010', 'Godavari Delta', 'MANGROVE', 'TROPICAL_WET', NULL, 'ACTIVE', 1700000000)"
        )
        v1.execSQL(
            "INSERT INTO local_records VALUES ('loc-draft-1', NULL, '10', 'BCP-0010', '2026-10-01', 12.5, 'MANGROVE', 'IPCC-WS2013-T1-v1', '{\"canopy_cover_pct\":50}', 'legacy draft', 'LOCAL_DRAFT', 1000, 1001)"
        )
        v1.execSQL(
            "INSERT INTO local_records VALUES ('loc-syncing-2', 'remote-77', '10', 'BCP-0010', '2026-10-02', 8.0, 'MANGROVE', 'IPCC-WS2013-T1-v1', '{\"canopy_cover_pct\":60}', NULL, 'SYNCING', 2000, 2002)"
        )
        v1.execSQL(
            "INSERT INTO local_records VALUES ('loc-synced-3', 'remote-99', '10', 'BCP-0010', '2026-10-03', 5.0, 'MANGROVE', 'IPCC-WS2013-T1-v1', '{\"canopy_cover_pct\":70}', 'done', 'SYNCED', 3000, 3003)"
        )
        v1.execSQL(
            "INSERT INTO local_evidence_queue VALUES ('ev-1', 'loc-syncing-2', '/tmp/p.jpg', 'p.jpg', 'image/jpeg', 'abc123', 'FIELD_PHOTO', 16.9, 82.2, 4.5, '2026-10-02', 'PENDING_UPLOAD', NULL, NULL, NULL, 1, 'timeout', 2500)"
        )
        v1.close()

        val v3 = Room.databaseBuilder(context, AppDatabase::class.java, dbV1Name)
            .addMigrations(AppDatabase.MIGRATION_1_2, AppDatabase.MIGRATION_2_3)
            .allowMainThreadQueries()
            .build()

        try {
            val r1 = v3.recordDao().getRecordById("loc-draft-1")!!
            assertThat(r1.remoteId).isNull()
            assertThat(r1.syncStatus).isEqualTo("LOCAL_DRAFT")
            assertThat(r1.activityType).isEqualTo("MONITORING_SURVEY")
            assertThat(r1.ownerUserId).isEmpty()
            assertThat(r1.clientRef).isEqualTo("andr_locdraft1")
            assertThat(r1.latitude).isNull()
            assertThat(r1.notes).isEqualTo("legacy draft")

            val r2 = v3.recordDao().getRecordById("loc-syncing-2")!!
            assertThat(r2.remoteId).isEqualTo("remote-77")
            assertThat(r2.syncStatus).isEqualTo("SYNCING")
            assertThat(r2.clientRef).isEqualTo("andr_locsyncing2")

            // Unowned legacy rows MUST be quarantined from owner-scoped queries (F-10)
            assertThat(v3.recordDao().getPendingRecordsForOwner("user-7")).isEmpty()

            val r3 = v3.recordDao().getRecordById("loc-synced-3")!!
            assertThat(r3.remoteId).isEqualTo("remote-99")
            assertThat(r3.syncStatus).isEqualTo("SYNCED")

            val evs = v3.evidenceDao().getEvidenceListForRecord("loc-syncing-2")
            assertThat(evs).hasSize(1)
            assertThat(evs[0].sha256).isEqualTo("abc123")
            assertThat(evs[0].retryCount).isEqualTo(1)
            assertThat(evs[0].ownerUserId).isEmpty()

            // C-03: quarantined legacy data is counted for the recovery notice: the LOCAL_DRAFT and the SYNCING
            // record (not the SYNCED one) and the one pending photo.
            val recovery = RecordRepository(v3.recordDao(), Gson()).legacyRecoveryCounts().first()
            assertThat(recovery).isEqualTo(LegacyRecoveryCounts(records = 2, photos = 1))

            // Verify new owner-scoped v3 inserts and user_projects mapping work cleanly
            v3.projectDao().upsertUserProjectRefs(listOf(UserProjectCrossRef(userId = "user-7", projectId = "10")))
            v3.recordDao().insertRecord(
                LocalRecord(
                    localId = "loc-v3-4",
                    ownerUserId = "user-7",
                    clientRef = "andr_locv34",
                    projectId = "10",
                    projectCode = "BCP-0010",
                    activityType = "PLANTING",
                    activityDate = "2026-12-04",
                    areaHa = 14.0,
                    latitude = 16.9004,
                    longitude = 82.2004,
                    accuracyMeters = 3.5f,
                    ecosystemType = "MANGROVE",
                    methodologyVersion = "IPCC-WS2013-T1-v1",
                    measurementsJson = "{}",
                    notes = "v3 owned insert",
                    syncStatus = "SYNC_PENDING"
                )
            )
            val ownedPending = v3.recordDao().getPendingRecordsForOwner("user-7")
            assertThat(ownedPending.map { it.localId }).containsExactly("loc-v3-4")
            assertThat(ownedPending.single().ownerUserId).isEqualTo("user-7")
        } finally {
            v3.close()
        }
    }

    @Test
    fun migrate2To3_fromThePublishedVersion2_keepsRecordsPhotosAndGpsAccuracy() = runBlocking<Unit> {
        // The published build's version 2: its own MIGRATION_1_2 added locationAccuracyM, not accuracyMeters.
        val v2 = createVersion1Database()
        v2.execSQL("ALTER TABLE local_records ADD COLUMN activityType TEXT NOT NULL DEFAULT 'MONITORING_SURVEY'")
        v2.execSQL("ALTER TABLE local_records ADD COLUMN latitude REAL")
        v2.execSQL("ALTER TABLE local_records ADD COLUMN longitude REAL")
        v2.execSQL("ALTER TABLE local_records ADD COLUMN locationAccuracyM REAL")
        v2.execSQL("INSERT INTO local_projects VALUES ('10', 'BCP-0010', 'Godavari Delta', 'MANGROVE', 'TROPICAL_WET', NULL, 'ACTIVE', 1700000000)")
        v2.execSQL(
            "INSERT INTO local_records VALUES ('loc-pub-1', NULL, '10', 'BCP-0010', '2026-10-01', 12.5, 'MANGROVE', 'IPCC-WS2013-T1-v1', '{}', 'unsent', 'SYNC_PENDING', 1000, 1001, 'PLANTING', 16.9, 82.2, 4.5)"
        )
        v2.execSQL(
            "INSERT INTO local_evidence_queue VALUES ('ev-pub-1', 'loc-pub-1', '/tmp/p.jpg', 'p.jpg', 'image/jpeg', 'abc123', 'FIELD_PHOTO', 16.9, 82.2, 4.5, '2026-10-01', 'PENDING_UPLOAD', NULL, NULL, NULL, 0, NULL, 2500)"
        )
        v2.version = 2
        v2.close()

        val v3 = Room.databaseBuilder(context, AppDatabase::class.java, dbV1Name)
            .addMigrations(AppDatabase.MIGRATION_1_2, AppDatabase.MIGRATION_2_3)
            .allowMainThreadQueries()
            .build()
        try {
            val r = v3.recordDao().getRecordById("loc-pub-1")!!
            assertThat(r.accuracyMeters).isEqualTo(4.5f)
            assertThat(r.activityType).isEqualTo("PLANTING")
            assertThat(r.latitude).isEqualTo(16.9)
            assertThat(r.notes).isEqualTo("unsent")
            assertThat(r.clientRef).isEqualTo("andr_locpub1")
            assertThat(v3.evidenceDao().getEvidenceListForRecord("loc-pub-1").map { it.id }).containsExactly("ev-pub-1")
        } finally {
            v3.close()
        }
    }

    @Test
    fun migrate2To3_usingExportedSchema_preservesDataAndAddsOwnershipColumns() {
        helper.createDatabase(dbV2Name, 2).apply {
            execSQL(
                "INSERT INTO local_projects VALUES ('7', 'BCP-0007', 'Pichavaram', 'MANGROVE', 'TROPICAL', NULL, 'ACTIVE', 1700000000)"
            )
            execSQL(
                "INSERT INTO local_records VALUES ('loc-v2-1', 'rem-88', '7', 'BCP-0007', 'PLANTING', '2026-12-04', 6.5, 11.4, 79.7, 4.0, 'MANGROVE', 'IPCC-WS2013-T1-v1', '{}', 'v2 notes', 'SYNCING', 1000, 1005)"
            )
            execSQL(
                "INSERT INTO local_evidence_queue VALUES ('ev-v2-1', 'loc-v2-1', '/tmp/v2.jpg', 'v2.jpg', 'image/jpeg', 'deadbeef', 'FIELD_PHOTO', 11.4, 79.7, 4.0, '2026-12-04', 'UPLOADED', '501', null, 'CLEAN', 0, null, 1006)"
            )
            close()
        }

        val migrated = helper.runMigrationsAndValidate(dbV2Name, 3, true, AppDatabase.MIGRATION_2_3)
        migrated.query("SELECT remoteId, activityType, ownerUserId, clientRef FROM local_records WHERE localId = 'loc-v2-1'").use { c ->
            assertThat(c.moveToFirst()).isTrue()
            assertThat(c.getString(0)).isEqualTo("rem-88")
            assertThat(c.getString(1)).isEqualTo("PLANTING")
            assertThat(c.getString(2)).isEmpty()
            assertThat(c.getString(3)).isEqualTo("andr_locv21")
        }
        migrated.close()
    }
}

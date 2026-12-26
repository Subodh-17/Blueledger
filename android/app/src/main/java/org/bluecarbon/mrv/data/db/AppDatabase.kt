package org.bluecarbon.mrv.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        LocalProject::class,
        UserProjectCrossRef::class,
        LocalRecord::class,
        LocalEvidence::class,
        SyncTransaction::class
    ],
    version = 3,
    exportSchema = true
)
abstract class AppDatabase : RoomDatabase() {

    abstract fun projectDao(): ProjectDao
    abstract fun recordDao(): RecordDao
    abstract fun evidenceDao(): EvidenceDao
    abstract fun syncTransactionDao(): SyncTransactionDao

    companion object {
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE local_records ADD COLUMN activityType TEXT NOT NULL DEFAULT 'MONITORING_SURVEY'")
                db.execSQL("ALTER TABLE local_records ADD COLUMN latitude REAL")
                db.execSQL("ALTER TABLE local_records ADD COLUMN longitude REAL")
                db.execSQL("ALTER TABLE local_records ADD COLUMN accuracyMeters REAL")
            }
        }

        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // Two builds shipped a version 2. The published one called this column locationAccuracyM.
                if (hasColumn(db, "local_records", "locationAccuracyM")) renameAccuracyColumn(db)

                // Legacy records/evidence created before v3 have no authenticated ownerRecorded; keep them
                // quarantined (ownerUserId = '') so they can never be uploaded or viewed under a different user.
                db.execSQL("ALTER TABLE local_records ADD COLUMN ownerUserId TEXT NOT NULL DEFAULT ''")
                db.execSQL("ALTER TABLE local_records ADD COLUMN clientRef TEXT NOT NULL DEFAULT ''")
                db.execSQL("UPDATE local_records SET clientRef = 'andr_' || replace(localId, '-', '') WHERE clientRef = ''")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_local_records_ownerUserId` ON `local_records` (`ownerUserId`)")

                db.execSQL("ALTER TABLE local_evidence_queue ADD COLUMN ownerUserId TEXT NOT NULL DEFAULT ''")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_local_evidence_queue_ownerUserId` ON `local_evidence_queue` (`ownerUserId`)")

                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `user_projects` (
                        `userId` TEXT NOT NULL,
                        `projectId` TEXT NOT NULL,
                        `cachedAt` INTEGER NOT NULL,
                        PRIMARY KEY(`userId`, `projectId`),
                        FOREIGN KEY(`projectId`) REFERENCES `local_projects`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE
                    )
                    """.trimIndent()
                )
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_user_projects_projectId` ON `user_projects` (`projectId`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_user_projects_userId` ON `user_projects` (`userId`)")
            }
        }

        private fun hasColumn(db: SupportSQLiteDatabase, table: String, column: String): Boolean =
            db.query("PRAGMA table_info(`$table`)").use { c ->
                val name = c.getColumnIndexOrThrow("name")
                generateSequence { if (c.moveToNext()) c.getString(name) else null }.any { it == column }
            }

        // Copies the table instead of RENAME COLUMN, which needs SQLite 3.25 (Android 11). Foreign keys are off while Room
        // migrates, so dropping the old table does not cascade to the queued photos.
        private fun renameAccuracyColumn(db: SupportSQLiteDatabase) {
            val same = "`localId`, `remoteId`, `projectId`, `projectCode`, `activityType`, `activityDate`, `areaHa`, `latitude`, `longitude`"
            val rest = "`ecosystemType`, `methodologyVersion`, `measurementsJson`, `notes`, `syncStatus`, `createdAt`, `updatedAt`"
            db.execSQL(
                """
                CREATE TABLE `local_records_new` (
                    `localId` TEXT NOT NULL, `remoteId` TEXT, `projectId` TEXT NOT NULL, `projectCode` TEXT NOT NULL,
                    `activityType` TEXT NOT NULL, `activityDate` TEXT NOT NULL, `areaHa` REAL NOT NULL,
                    `latitude` REAL, `longitude` REAL, `accuracyMeters` REAL,
                    `ecosystemType` TEXT NOT NULL, `methodologyVersion` TEXT NOT NULL, `measurementsJson` TEXT NOT NULL,
                    `notes` TEXT, `syncStatus` TEXT NOT NULL, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL,
                    PRIMARY KEY(`localId`),
                    FOREIGN KEY(`projectId`) REFERENCES `local_projects`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE
                )
                """.trimIndent()
            )
            db.execSQL("INSERT INTO `local_records_new` ($same, `accuracyMeters`, $rest) SELECT $same, `locationAccuracyM`, $rest FROM `local_records`")
            db.execSQL("DROP TABLE `local_records`")
            db.execSQL("ALTER TABLE `local_records_new` RENAME TO `local_records`")
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_local_records_projectId` ON `local_records` (`projectId`)")
        }

        @Volatile
        private var INSTANCE: AppDatabase? = null

        fun getDatabase(context: Context): AppDatabase {
            return INSTANCE ?: synchronized(this) {
                val instance = Room.databaseBuilder(
                    context.applicationContext,
                    AppDatabase::class.java,
                    "blue_carbon_mrv.db"
                )
                    .addMigrations(MIGRATION_1_2, MIGRATION_2_3)
                    .build()
                INSTANCE = instance
                instance
            }
        }
    }
}

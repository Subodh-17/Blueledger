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

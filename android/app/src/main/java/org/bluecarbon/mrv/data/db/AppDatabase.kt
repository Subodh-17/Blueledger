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
        LocalRecord::class,
        LocalEvidence::class,
        SyncTransaction::class
    ],
    version = 2,
    exportSchema = true
)
abstract class AppDatabase : RoomDatabase() {

    abstract fun projectDao(): ProjectDao
    abstract fun recordDao(): RecordDao
    abstract fun evidenceDao(): EvidenceDao
    abstract fun syncTransactionDao(): SyncTransactionDao

    companion object {
        @Volatile
        private var INSTANCE: AppDatabase? = null

        val MIGRATION_1_2: Migration = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE local_records ADD COLUMN activityType TEXT NOT NULL DEFAULT 'MONITORING_SURVEY'")
                db.execSQL("ALTER TABLE local_records ADD COLUMN latitude REAL")
                db.execSQL("ALTER TABLE local_records ADD COLUMN longitude REAL")
                db.execSQL("ALTER TABLE local_records ADD COLUMN locationAccuracyM REAL")
            }
        }

        fun getDatabase(context: Context): AppDatabase {
            return INSTANCE ?: synchronized(this) {
                val instance = Room.databaseBuilder(
                    context.applicationContext,
                    AppDatabase::class.java,
                    "blue_carbon_mrv.db"
                ).addMigrations(MIGRATION_1_2).build()
                INSTANCE = instance
                instance
            }
        }
    }
}

package org.bluecarbon.mrv.sync

import android.content.Context
import androidx.work.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import java.util.Collections
import java.util.concurrent.TimeUnit

object SyncManager {

    private const val SYNC_WORK_NAME = "mrv_offline_sync_work"
    private val activeSyncJobs: MutableSet<Job> = Collections.synchronizedSet(mutableSetOf())

    fun registerActiveSyncJob(job: Job?) {
        if (job != null) activeSyncJobs.add(job)
    }

    fun unregisterActiveSyncJob(job: Job?) {
        if (job != null) activeSyncJobs.remove(job)
    }

    fun cancelActiveSyncJobs() {
        val snapshot = synchronized(activeSyncJobs) { activeSyncJobs.toList() }
        snapshot.forEach { job ->
            job.cancel(CancellationException("Session invalidated or logged out"))
        }
    }

    fun schedulePeriodicSync(context: Context) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        val syncRequest = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()

        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            SYNC_WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            syncRequest
        )
    }

    fun triggerImmediateSync(context: Context) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        val syncRequest = OneTimeWorkRequestBuilder<SyncWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            "${SYNC_WORK_NAME}_immediate",
            ExistingWorkPolicy.REPLACE,
            syncRequest
        )
    }

    fun cancelAllSync(context: Context) {
        cancelActiveSyncJobs()
        runCatching {
            val wm = WorkManager.getInstance(context)
            wm.cancelUniqueWork(SYNC_WORK_NAME)
            wm.cancelUniqueWork("${SYNC_WORK_NAME}_immediate")
        }
    }
}

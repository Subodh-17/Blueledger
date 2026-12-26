package org.bluecarbon.mrv.util

import android.location.Location
import android.os.Build
import android.os.SystemClock

/**
 * A location fix as captured for evidence.
 *
 * [ageMillis] is measured on the monotonic elapsed-realtime clock (not wall time) when the fix was read.
 * [hasAccuracy] is false when the provider reported no horizontal accuracy; Android then reports
 * [accuracyMeters] as 0, which must never be mistaken for a perfect fix.
 */
data class GpsReading(
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Float,
    val isMock: Boolean,
    val timestamp: Long,
    val ageMillis: Long,
    val hasAccuracy: Boolean
) {
    val isFresh: Boolean
        get() = ageMillis in 0..LocationHelper.MAX_FIX_AGE_MS

    val isAccurate: Boolean
        get() = hasAccuracy && accuracyMeters.isFinite() &&
            accuracyMeters > 0f && accuracyMeters <= LocationHelper.MAX_ACCURACY_M

    val hasValidCoordinates: Boolean
        get() = latitude.isFinite() && longitude.isFinite() &&
            latitude in -90.0..90.0 && longitude in -180.0..180.0

    val isAcceptable: Boolean
        get() = !isMock && isAccurate && isFresh && hasValidCoordinates
}

object LocationHelper {
    /** Maximum horizontal accuracy radius accepted for plot evidence. */
    const val MAX_ACCURACY_M = 15.0f

    /**
     * Maximum age of a fix at capture time. A walking field officer covers roughly 40 m in 30 s, so older
     * fixes (including a cached last-known location from another site) are rejected.
     */
    const val MAX_FIX_AGE_MS = 30_000L

    /** How long to wait for a live fix before giving up. */
    const val FIX_TIMEOUT_MS = 30_000L

    /** Age is unknown (no elapsed-realtime stamp, or a stamp from a previous boot) -> treated as stale. */
    const val UNKNOWN_AGE = Long.MAX_VALUE

    fun isMock(location: Location): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            location.isMock
        } else {
            @Suppress("DEPRECATION")
            location.isFromMockProvider
        }
    }

    /** Age of a fix in ms from two elapsed-realtime stamps; [UNKNOWN_AGE] when it cannot be trusted. */
    fun fixAgeMillis(nowElapsedRealtimeNanos: Long, fixElapsedRealtimeNanos: Long): Long {
        if (fixElapsedRealtimeNanos <= 0L) return UNKNOWN_AGE
        val deltaNanos = nowElapsedRealtimeNanos - fixElapsedRealtimeNanos
        if (deltaNanos < 0L) return UNKNOWN_AGE
        return deltaNanos / 1_000_000L
    }

    fun parseReading(
        location: Location,
        nowElapsedRealtimeNanos: Long = SystemClock.elapsedRealtimeNanos()
    ): GpsReading {
        return GpsReading(
            latitude = location.latitude,
            longitude = location.longitude,
            accuracyMeters = location.accuracy,
            isMock = isMock(location),
            timestamp = location.time,
            ageMillis = fixAgeMillis(nowElapsedRealtimeNanos, location.elapsedRealtimeNanos),
            hasAccuracy = location.hasAccuracy()
        )
    }
}

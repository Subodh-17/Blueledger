package org.bluecarbon.mrv

import org.bluecarbon.mrv.util.GpsReading
import org.bluecarbon.mrv.util.LocationHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LocationHelperTest {

    private fun reading(
        accuracyMeters: Float = 8.5f,
        isMock: Boolean = false,
        ageMillis: Long = 2_000L,
        hasAccuracy: Boolean = true,
        latitude: Double = 21.9497,
        longitude: Double = 89.1833
    ) = GpsReading(
        latitude = latitude,
        longitude = longitude,
        accuracyMeters = accuracyMeters,
        isMock = isMock,
        timestamp = System.currentTimeMillis(),
        ageMillis = ageMillis,
        hasAccuracy = hasAccuracy
    )

    @Test
    fun gpsReading_acceptableWhenFreshAccurateAndReal() {
        assertTrue(reading().isAcceptable)
        assertTrue(reading(ageMillis = LocationHelper.MAX_FIX_AGE_MS).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenMockLocation() {
        assertFalse(reading(accuracyMeters = 3.0f, isMock = true).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenInaccurate() {
        assertFalse(reading(accuracyMeters = 25.0f).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenStale() {
        val stale = reading(ageMillis = LocationHelper.MAX_FIX_AGE_MS + 1)
        assertFalse(stale.isFresh)
        assertFalse(stale.isAcceptable)
        // A last-known fix from hours ago must never pass, however accurate it was.
        assertFalse(reading(accuracyMeters = 2.0f, ageMillis = 3 * 60 * 60 * 1000L).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenAgeUnknown() {
        assertFalse(reading(ageMillis = LocationHelper.UNKNOWN_AGE).isAcceptable)
        assertFalse(reading(ageMillis = -1L).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenAccuracyNotReported() {
        // Android reports accuracy 0.0 when a fix has no accuracy; that is not a perfect fix.
        assertFalse(reading(accuracyMeters = 0.0f, hasAccuracy = false).isAcceptable)
        assertFalse(reading(accuracyMeters = 0.0f, hasAccuracy = true).isAcceptable)
        assertFalse(reading(accuracyMeters = Float.NaN).isAcceptable)
    }

    @Test
    fun gpsReading_unacceptableWhenCoordinatesInvalid() {
        assertFalse(reading(latitude = 91.0).isAcceptable)
        assertFalse(reading(longitude = Double.NaN).isAcceptable)
    }

    @Test
    fun fixAgeMillis_usesElapsedRealtimeAndRejectsUntrustworthyStamps() {
        val now = 500_000_000_000L // 500 s since boot, in nanoseconds
        assertEquals(1_500L, LocationHelper.fixAgeMillis(now, now - 1_500_000_000L))
        assertEquals(0L, LocationHelper.fixAgeMillis(now, now))
        // No elapsed-realtime stamp on the fix.
        assertEquals(LocationHelper.UNKNOWN_AGE, LocationHelper.fixAgeMillis(now, 0L))
        // Stamp later than "now": cached from a previous boot, so its age cannot be trusted.
        assertEquals(LocationHelper.UNKNOWN_AGE, LocationHelper.fixAgeMillis(now, now + 1L))
    }
}

package org.bluecarbon.mrv

import com.google.common.truth.Truth.assertThat
import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import org.bluecarbon.mrv.ui.screens.legacyRecoverySummary
import org.junit.Test

class LegacyRecoverySummaryUnitTest {

    @Test
    fun summary_pluralisesAndOmitsZeroParts() {
        assertThat(legacyRecoverySummary(LegacyRecoveryCounts(1, 0))).isEqualTo("1 unsynced record")
        assertThat(legacyRecoverySummary(LegacyRecoveryCounts(0, 1))).isEqualTo("1 photo")
        assertThat(legacyRecoverySummary(LegacyRecoveryCounts(3, 2))).isEqualTo("3 unsynced records and 2 photos")
    }

    @Test
    fun needsRecovery_onlyWhenSomethingIsHeld() {
        assertThat(LegacyRecoveryCounts.NONE.needsRecovery).isFalse()
        assertThat(LegacyRecoveryCounts(0, 1).needsRecovery).isTrue()
        assertThat(LegacyRecoveryCounts(1, 0).needsRecovery).isTrue()
    }
}

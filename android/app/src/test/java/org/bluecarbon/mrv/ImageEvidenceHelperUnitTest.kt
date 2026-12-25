package org.bluecarbon.mrv

import com.google.common.truth.Truth.assertThat
import com.google.common.truth.Truth.assertWithMessage
import org.bluecarbon.mrv.util.ImageEvidenceHelper
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ImageEvidenceHelperUnitTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun calculateSampleSize_boundsLargeSensorsAndPreservesWithinLimitImages() {
        assertThat(ImageEvidenceHelper.calculateSampleSize(1280, 720, 1920)).isEqualTo(1)
        assertThat(ImageEvidenceHelper.calculateSampleSize(1920, 1080, 1920)).isEqualTo(1)
        // 12 MP (4000x3000): must subsample >= 2x so decoded buffer is ~12 MB rather than ~48 MB
        assertThat(ImageEvidenceHelper.calculateSampleSize(4000, 3000, 1920)).isEqualTo(2)
        // 48 MP (8000x6000): must subsample >= 4x to stay within MAX_DECODE_PIXELS budget
        assertThat(ImageEvidenceHelper.calculateSampleSize(8000, 6000, 1920)).isEqualTo(4)
        // 108 MP (12000x9000): must subsample >= 8x
        assertThat(ImageEvidenceHelper.calculateSampleSize(12000, 9000, 1920)).isEqualTo(8)
    }

    @Test
    fun computeTargetDimensions_maintainsAspectRatioWithinMaxDimension() {
        assertThat(ImageEvidenceHelper.computeTargetDimensions(4000, 3000, 1920)).isEqualTo(1920 to 1440)
        assertThat(ImageEvidenceHelper.computeTargetDimensions(3000, 4000, 1920)).isEqualTo(1440 to 1920)
        assertThat(ImageEvidenceHelper.computeTargetDimensions(1600, 1200, 1920)).isEqualTo(1600 to 1200)
    }

    @Test
    fun hasValidJpegSignature_rejectsEmptyTruncatedAndPngFiles() {
        val empty = tmp.newFile("empty.jpg")
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(empty)).isFalse()

        val truncated = tmp.newFile("short.jpg").apply {
            writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()))
        }
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(truncated)).isFalse()

        val pngDisguised = tmp.newFile("fake.jpg").apply {
            writeBytes(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 1))
        }
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(pngDisguised)).isFalse()

        val validJpegHeader = tmp.newFile("valid.jpg").apply {
            writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1))
        }
        assertThat(ImageEvidenceHelper.hasValidJpegSignature(validJpegHeader)).isTrue()
    }

    // --- C-07: structural JPEG validation (CP-02.2) ---

    private fun b(vararg v: Int) = ByteArray(v.size) { v[it].toByte() }

    /** SOI, APP1 carrying an embedded thumbnail EOI (FFD9), SOF0, DHT, SOS, entropy data with stuffing and RST, EOI. */
    private fun syntheticJpeg(): ByteArray =
        b(0xFF, 0xD8) +
            b(0xFF, 0xE1, 0x00, 0x08, 0x45, 0x78, 0xFF, 0xD8, 0xFF, 0xD9) +   // APP1 len 8 with fake thumbnail SOI/EOI
            b(0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00) + // SOF0
            b(0xFF, 0xC4, 0x00, 0x04, 0x00, 0x00) +                            // DHT
            b(0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00) +   // SOS
            b(0x12, 0x34, 0xFF, 0x00, 0x56, 0xFF, 0xD0, 0x78, 0x9A) +         // entropy data, FF00 stuffing, RST0
            b(0xFF, 0xD9)                                                       // EOI

    @Test
    fun hasCompleteJpegStructure_acceptsWellFormedAndVendorTrailer() {
        val ok = tmp.newFile("ok.jpg").apply { writeBytes(syntheticJpeg()) }
        assertThat(ImageEvidenceHelper.hasCompleteJpegStructure(ok)).isTrue()

        val trailer = tmp.newFile("trailer.jpg").apply { writeBytes(syntheticJpeg() + ByteArray(64) { 0x5A }) }
        assertThat(ImageEvidenceHelper.hasCompleteJpegStructure(trailer)).isTrue()
    }

    @Test
    fun hasCompleteJpegStructure_rejectsEveryTruncationPoint() {
        val full = syntheticJpeg()
        // Every strict prefix is incomplete, including those that end just after the thumbnail's embedded FFD9.
        for (len in 0 until full.size) {
            val f = tmp.newFile("trunc_$len.jpg").apply { writeBytes(full.copyOf(len)) }
            assertWithMessage("prefix length $len").that(ImageEvidenceHelper.hasCompleteJpegStructure(f)).isFalse()
        }
    }

    @Test
    fun hasCompleteJpegStructure_rejectsHeaderOnlyAndNoScan() {
        val headerOnly = tmp.newFile("header.jpg").apply {
            writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1))
        }
        assertThat(ImageEvidenceHelper.hasCompleteJpegStructure(headerOnly)).isFalse()

        val noScan = tmp.newFile("noscan.jpg").apply {
            writeBytes(b(0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9))
        }
        assertThat(ImageEvidenceHelper.hasCompleteJpegStructure(noScan)).isFalse()
    }

    @Test
    fun displayedDimensions_swapsOnlyForQuarterTurnOrientations() {
        // EXIF orientation values: 1 normal, 2 flip-h, 3 rotate-180, 4 flip-v, 5 transpose, 6 rotate-90, 7 transverse, 8 rotate-270
        for (o in listOf(1, 2, 3, 4)) assertThat(ImageEvidenceHelper.displayedDimensions(4000, 3000, o)).isEqualTo(4000 to 3000)
        for (o in listOf(5, 6, 7, 8)) assertThat(ImageEvidenceHelper.displayedDimensions(4000, 3000, o)).isEqualTo(3000 to 4000)
    }
}

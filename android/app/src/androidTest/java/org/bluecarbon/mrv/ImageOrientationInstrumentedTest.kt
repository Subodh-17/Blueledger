package org.bluecarbon.mrv

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import androidx.exifinterface.media.ExifInterface
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.common.truth.Truth.assertThat
import com.google.common.truth.Truth.assertWithMessage
import org.bluecarbon.mrv.util.ImageEvidenceHelper
import org.junit.After
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream

/**
 * CP-02.2 regression tests for C-01 (EXIF-rotated evidence was stretched on API 28+) and
 * C-07 (truncated JPEGs were accepted as evidence).
 *
 * Each source is a 4000x3000 (12 MP) sensor-orientation JPEG with four coloured quadrants
 * (TL red, TR green, BL blue, BR yellow) and an EXIF orientation tag. The processed evidence must:
 *  - have the displayed (post-orientation) size, bounded to 1920 px, with the aspect ratio preserved;
 *  - show the quadrants where a viewer that honours EXIF would show them;
 *  - carry no rotation tag, because the rotation is already applied to the pixels.
 */
@RunWith(AndroidJUnit4::class)
class ImageOrientationInstrumentedTest {

    private lateinit var context: Context
    private val files = mutableListOf<File>()

    private enum class Q { RED, GREEN, BLUE, YELLOW, OTHER }

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
    }

    @After
    fun tearDown() {
        files.forEach { it.delete() }
    }

    private fun quadrantJpeg(name: String, orientation: Int?, w: Int = 4000, h: Int = 3000): File {
        val f = File(context.cacheDir, name).also { files += it }
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        fun paint(color: Int) = Paint().apply { this.color = color }
        c.drawRect(0f, 0f, w / 2f, h / 2f, paint(Color.RED))
        c.drawRect(w / 2f, 0f, w.toFloat(), h / 2f, paint(Color.GREEN))
        c.drawRect(0f, h / 2f, w / 2f, h.toFloat(), paint(Color.BLUE))
        c.drawRect(w / 2f, h / 2f, w.toFloat(), h.toFloat(), paint(Color.YELLOW))
        FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.JPEG, 92, it) }
        bmp.recycle()
        if (orientation != null) {
            ExifInterface(f.absolutePath).apply {
                setAttribute(ExifInterface.TAG_ORIENTATION, orientation.toString())
                saveAttributes()
            }
        }
        return f
    }

    private fun classify(px: Int): Q {
        val r = Color.red(px); val g = Color.green(px); val b = Color.blue(px)
        return when {
            r > 180 && g < 90 && b < 90 -> Q.RED
            r < 90 && g > 180 && b < 90 -> Q.GREEN
            r < 90 && g < 90 && b > 180 -> Q.BLUE
            r > 180 && g > 180 && b < 90 -> Q.YELLOW
            else -> Q.OTHER
        }
    }

    private fun assertProcessed(
        orientation: Int,
        expectedW: Int,
        expectedH: Int,
        tl: Q, tr: Q, bl: Q, br: Q,
        allowImageDecoder: Boolean = true
    ) {
        val path = if (allowImageDecoder) "decoder" else "bitmapfactory"
        val src = quadrantJpeg("orient_${orientation}_${path}_src.jpg", orientation)
        val out = File(context.cacheDir, "orient_${orientation}_${path}_out.jpg").also { files += it }

        val result = ImageEvidenceHelper.processCapturedJpeg(src, out, null, allowImageDecoder = allowImageDecoder)

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(out.absolutePath, bounds)
        val label = "path=$path orientation=$orientation result=${result.width}x${result.height} file=${bounds.outWidth}x${bounds.outHeight}"

        assertWithMessage(label).that(result.width to result.height).isEqualTo(expectedW to expectedH)
        assertWithMessage(label).that(bounds.outWidth to bounds.outHeight).isEqualTo(expectedW to expectedH)
        val srcAspect = if (expectedW > expectedH) 4000.0 / 3000.0 else 3000.0 / 4000.0
        assertWithMessage("$label aspect").that(result.width.toDouble() / result.height).isWithin(0.01 * srcAspect).of(srcAspect)

        val tag = ExifInterface(out.absolutePath).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_UNDEFINED)
        assertWithMessage("$label: rotation already applied to pixels, so no rotate/flip tag may remain")
            .that(tag).isAnyOf(ExifInterface.ORIENTATION_UNDEFINED, ExifInterface.ORIENTATION_NORMAL)

        val decoded = BitmapFactory.decodeFile(out.absolutePath)
        try {
            val w = decoded.width; val h = decoded.height
            val actual = listOf(
                classify(decoded.getPixel(w / 4, h / 4)),
                classify(decoded.getPixel(w * 3 / 4, h / 4)),
                classify(decoded.getPixel(w / 4, h * 3 / 4)),
                classify(decoded.getPixel(w * 3 / 4, h * 3 / 4))
            )
            assertWithMessage("$label quadrants [TL, TR, BL, BR]").that(actual).containsExactly(tl, tr, bl, br).inOrder()
        } finally {
            decoded.recycle()
        }
    }

    @Test
    fun orientationNormal_keepsLandscapeAndQuadrants() =
        assertProcessed(ExifInterface.ORIENTATION_NORMAL, 1920, 1440, Q.RED, Q.GREEN, Q.BLUE, Q.YELLOW)

    @Test
    fun orientationRotate180_keepsLandscapeAndTurnsUpsideDown() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_180, 1920, 1440, Q.YELLOW, Q.BLUE, Q.GREEN, Q.RED)

    @Test
    fun orientationRotate90_producesUnstretchedPortrait() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_90, 1440, 1920, Q.BLUE, Q.RED, Q.YELLOW, Q.GREEN)

    @Test
    fun orientationRotate270_producesUnstretchedPortrait() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_270, 1440, 1920, Q.GREEN, Q.YELLOW, Q.RED, Q.BLUE)

    @Test
    fun orientationTranspose_producesUnstretchedPortrait() =
        assertProcessed(ExifInterface.ORIENTATION_TRANSPOSE, 1440, 1920, Q.RED, Q.BLUE, Q.GREEN, Q.YELLOW)

    @Test
    fun orientationTransverse_producesUnstretchedPortrait() =
        assertProcessed(ExifInterface.ORIENTATION_TRANSVERSE, 1440, 1920, Q.YELLOW, Q.GREEN, Q.BLUE, Q.RED)

    // --- Same expectations on the BitmapFactory path used on API 26-27 and after an ImageDecoder failure ---

    @Test
    fun fallbackPath_orientationNormal() =
        assertProcessed(ExifInterface.ORIENTATION_NORMAL, 1920, 1440, Q.RED, Q.GREEN, Q.BLUE, Q.YELLOW, allowImageDecoder = false)

    @Test
    fun fallbackPath_orientationRotate180() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_180, 1920, 1440, Q.YELLOW, Q.BLUE, Q.GREEN, Q.RED, allowImageDecoder = false)

    @Test
    fun fallbackPath_orientationRotate90() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_90, 1440, 1920, Q.BLUE, Q.RED, Q.YELLOW, Q.GREEN, allowImageDecoder = false)

    @Test
    fun fallbackPath_orientationRotate270() =
        assertProcessed(ExifInterface.ORIENTATION_ROTATE_270, 1440, 1920, Q.GREEN, Q.YELLOW, Q.RED, Q.BLUE, allowImageDecoder = false)

    @Test
    fun fallbackPath_orientationTranspose() =
        assertProcessed(ExifInterface.ORIENTATION_TRANSPOSE, 1440, 1920, Q.RED, Q.BLUE, Q.GREEN, Q.YELLOW, allowImageDecoder = false)

    @Test
    fun fallbackPath_orientationTransverse() =
        assertProcessed(ExifInterface.ORIENTATION_TRANSVERSE, 1440, 1920, Q.YELLOW, Q.GREEN, Q.BLUE, Q.RED, allowImageDecoder = false)

    @Test
    fun truncatedJpeg_isRejectedAndLeavesNoOutput() {
        val src = quadrantJpeg("trunc_full.jpg", null, 2000, 1500)
        val bytes = src.readBytes()
        val truncated = File(context.cacheDir, "trunc_third.jpg").also { files += it }
        truncated.writeBytes(bytes.copyOf(bytes.size / 3))
        val out = File(context.cacheDir, "trunc_out.jpg").also { files += it }

        assertThrows(IllegalArgumentException::class.java) {
            ImageEvidenceHelper.processCapturedJpeg(truncated, out, null)
        }
        assertThat(out.exists()).isFalse()
    }

    @Test
    fun jpegWithVendorTrailerAfterEoi_isStillAccepted() {
        // Some OEM cameras append proprietary data after the EOI marker; that must not be treated as corruption.
        val src = quadrantJpeg("trailer_src.jpg", null, 2000, 1500)
        src.appendBytes(ByteArray(2048) { (it % 251).toByte() })
        val out = File(context.cacheDir, "trailer_out.jpg").also { files += it }

        val result = ImageEvidenceHelper.processCapturedJpeg(src, out, null)
        assertThat(result.width to result.height).isEqualTo(1920 to 1440)
    }
}

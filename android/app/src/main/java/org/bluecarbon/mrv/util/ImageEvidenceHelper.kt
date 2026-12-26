package org.bluecarbon.mrv.util

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.location.Location
import android.os.Build
import androidx.exifinterface.media.ExifInterface
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt

data class ProcessedImageResult(
    val file: File,
    val width: Int,
    val height: Int,
    val sizeBytes: Long,
    val sha256: String
)

class ImageMemoryException(message: String, cause: Throwable? = null) :
    IllegalStateException(message, cause)

object ImageEvidenceHelper {
    const val MAX_DIMENSION_PX = 1920
    const val MAX_IMAGE_BYTES = 5 * 1024 * 1024 // 5 MB field upload ceiling (backend accepts up to 25 MB)
    const val DEFAULT_JPEG_QUALITY = 85

    /**
     * Hard decode pixel budget (~4.5M pixels ≈ 18 MB in ARGB_8888 / ~9 MB in RGB_565)
     * so high-megapixel physical cameras (12-200 MP) never allocate multi-48MB bitmaps in heap.
     */
    const val MAX_DECODE_PIXELS = 4_500_000L

    /**
     * Computes power-of-two inSampleSize ensuring decoded dimensions stay within a tight memory ceiling
     * and near [maxDim] instead of keeping full 4000x3000+ sensor buffers in RAM.
     */
    fun calculateSampleSize(
        width: Int,
        height: Int,
        maxDim: Int = MAX_DIMENSION_PX,
        maxPixels: Long = MAX_DECODE_PIXELS
    ): Int {
        if (width <= 0 || height <= 0) return 1
        var inSampleSize = 1
        val maxAllowedSide = (maxDim * 1.1).toInt().coerceAtLeast(maxDim)
        while (true) {
            val sampledW = width / inSampleSize
            val sampledH = height / inSampleSize
            val sampledPixels = sampledW.toLong() * sampledH.toLong()
            val exceedsDim = sampledW > maxAllowedSide || sampledH > maxAllowedSide
            val exceedsPixels = sampledPixels > maxPixels
            if (!exceedsDim && !exceedsPixels) break
            val next = inSampleSize * 2
            if ((width / next) < 1 || (height / next) < 1) break
            inSampleSize = next
        }
        return max(1, inSampleSize)
    }

    internal fun computeTargetDimensions(width: Int, height: Int, maxDim: Int = MAX_DIMENSION_PX): Pair<Int, Int> {
        if (width <= 0 || height <= 0) return 1 to 1
        if (width <= maxDim && height <= maxDim) return width to height
        val ratio = maxDim.toFloat() / max(width, height).toFloat()
        return max(1, (width * ratio).roundToInt()) to max(1, (height * ratio).roundToInt())
    }

    /** True when an EXIF orientation swaps the displayed width and height (90/270 rotations, transpose, transverse). */
    internal fun swapsDimensions(orientation: Int): Boolean = orientation in setOf(
        ExifInterface.ORIENTATION_ROTATE_90,
        ExifInterface.ORIENTATION_ROTATE_270,
        ExifInterface.ORIENTATION_TRANSPOSE,
        ExifInterface.ORIENTATION_TRANSVERSE
    )

    /** Size of the image as a viewer shows it, i.e. after applying the EXIF orientation to the stored size. */
    internal fun displayedDimensions(storedWidth: Int, storedHeight: Int, orientation: Int): Pair<Int, Int> =
        if (swapsDimensions(orientation)) storedHeight to storedWidth else storedWidth to storedHeight

    fun hasValidJpegSignature(file: File): Boolean {
        if (!file.exists() || file.length() < 12L) return false
        val header = ByteArray(3)
        FileInputStream(file).use { fis ->
            if (fis.read(header) != 3) return false
        }
        return header[0] == 0xFF.toByte() && header[1] == 0xD8.toByte() && header[2] == 0xFF.toByte()
    }

    /**
     * Walks the JPEG marker structure from SOI to EOI: header segments are skipped by their declared length
     * (so an EOI inside an embedded EXIF thumbnail is not mistaken for the end of the image), and each scan's
     * entropy-coded data is read until the next marker. Returns false for a missing SOI, a segment or scan
     * that runs past the end of the file (truncation), or no frame/scan before EOI. Bytes after EOI
     * (vendor trailers) are allowed.
     */
    fun hasCompleteJpegStructure(file: File): Boolean {
        if (!file.exists() || file.length() < 12L) return false
        return try {
            java.io.BufferedInputStream(FileInputStream(file), 64 * 1024).use { input ->
                fun next(): Int = input.read().also { if (it < 0) throw java.io.EOFException() }
                fun skipFully(count: Long) {
                    var remaining = count
                    while (remaining > 0) {
                        val skipped = input.skip(remaining)
                        if (skipped <= 0) { next(); remaining-- } else remaining -= skipped
                    }
                }
                if (next() != 0xFF || next() != 0xD8) return false
                var sawFrame = false
                var sawScan = false
                var pendingMarker = -1
                while (true) {
                    val marker = if (pendingMarker >= 0) {
                        pendingMarker.also { pendingMarker = -1 }
                    } else {
                        if (next() != 0xFF) return false
                        var m = next()
                        while (m == 0xFF) m = next() // fill bytes
                        m
                    }
                    when (marker) {
                        0xD9 -> return sawFrame && sawScan
                        0x01, in 0xD0..0xD7 -> continue // standalone markers
                    }
                    val length = (next() shl 8) or next()
                    if (length < 2) return false
                    skipFully((length - 2).toLong())
                    if (marker in 0xC0..0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC) sawFrame = true
                    if (marker == 0xDA) {
                        sawScan = true
                        // Entropy-coded data: FF00 is a stuffed byte and FFD0-FFD7 are restart markers; any other
                        // FFxx ends the scan and is handled as the next marker.
                        while (pendingMarker < 0) {
                            if (next() != 0xFF) continue
                            var n = next()
                            while (n == 0xFF) n = next()
                            if (n != 0x00 && n !in 0xD0..0xD7) pendingMarker = n
                        }
                    }
                }
                @Suppress("UNREACHABLE_CODE")
                (false)
            }
        } catch (_: java.io.EOFException) {
            false
        } catch (_: java.io.IOException) {
            false
        }
    }

    fun decodePreviewBitmap(file: File, maxPreviewPx: Int = 1024): Bitmap? {
        if (!file.exists() || file.length() <= 0L) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            val opts = BitmapFactory.Options().apply {
                inSampleSize = calculateSampleSize(bounds.outWidth, bounds.outHeight, maxPreviewPx, 1_500_000L)
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            BitmapFactory.decodeFile(file.absolutePath, opts)
        } catch (_: OutOfMemoryError) {
            null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Decodes [sourceFile] within the memory budget, applies its EXIF orientation to the pixels, bounds the
     * displayed size to [MAX_DIMENSION_PX] with the aspect ratio preserved, and writes a JPEG with capture
     * metadata and no rotation tag. [allowImageDecoder] = false forces the API 26-27 BitmapFactory path (tests).
     */
    fun processCapturedJpeg(
        sourceFile: File,
        targetFile: File,
        gpsReading: GpsReading?,
        capturedAtMillis: Long = System.currentTimeMillis(),
        allowImageDecoder: Boolean = true
    ): ProcessedImageResult {
        require(sourceFile.exists() && sourceFile.length() > 0L) { "Captured image file is empty or missing" }
        require(hasCompleteJpegStructure(sourceFile)) { "Captured image is truncated or not a complete JPEG" }

        val origExif = runCatching { ExifInterface(sourceFile.absolutePath) }.getOrNull()
        val orientation = origExif?.getAttributeInt(
            ExifInterface.TAG_ORIENTATION,
            ExifInterface.ORIENTATION_NORMAL
        ) ?: ExifInterface.ORIENTATION_NORMAL

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(sourceFile.absolutePath, bounds)
        require(bounds.outWidth > 0 && bounds.outHeight > 0) { "Captured file is not a valid image" }

        val scaled = try {
            decodeAndScaleBounded(sourceFile, bounds.outWidth, bounds.outHeight, orientation, allowImageDecoder)
        } catch (oom: OutOfMemoryError) {
            targetFile.delete()
            throw ImageMemoryException("Insufficient memory to process image. Retry or close background apps.", oom)
        }

        targetFile.parentFile?.mkdirs()
        var quality = DEFAULT_JPEG_QUALITY
        var written = false
        try {
            while (quality >= 55) {
                FileOutputStream(targetFile).use { fos ->
                    scaled.compress(Bitmap.CompressFormat.JPEG, quality, fos)
                }
                if (targetFile.length() <= MAX_IMAGE_BYTES) {
                    written = true
                    break
                }
                quality -= 15
            }
            if (!written || targetFile.length() > MAX_IMAGE_BYTES) {
                targetFile.delete()
                throw IllegalStateException("Compressed JPEG exceeds ${MAX_IMAGE_BYTES / (1024 * 1024)} MB maximum size")
            }
            if (!hasCompleteJpegStructure(targetFile)) {
                targetFile.delete()
                throw IllegalStateException("Output file failed JPEG signature verification")
            }

            writeExifMetadata(targetFile, gpsReading, capturedAtMillis)

            return ProcessedImageResult(
                file = targetFile,
                width = scaled.width,
                height = scaled.height,
                sizeBytes = targetFile.length(),
                sha256 = CryptoUtils.sha256(targetFile)
            )
        } catch (oom: OutOfMemoryError) {
            targetFile.delete()
            throw ImageMemoryException("Insufficient memory while saving evidence JPEG.", oom)
        } catch (t: Throwable) {
            targetFile.delete()
            throw t
        } finally {
            scaled.recycle()
        }
    }

    private fun decodeAndScaleBounded(
        sourceFile: File,
        origWidth: Int,
        origHeight: Int,
        orientation: Int,
        allowImageDecoder: Boolean
    ): Bitmap {
        if (allowImageDecoder && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            // ImageDecoder applies the EXIF orientation before scaling, so setTargetSize is in DISPLAYED
            // coordinates. Passing the stored (sensor) size here stretched every 90/270-degree capture (C-01).
            val (displayW, displayH) = displayedDimensions(origWidth, origHeight, orientation)
            val (targetW, targetH) = computeTargetDimensions(displayW, displayH, MAX_DIMENSION_PX)
            val imageDecoderResult = runCatching {
                val source = ImageDecoder.createSource(sourceFile)
                ImageDecoder.decodeBitmap(source) { decoder, _, _ ->
                    decoder.setTargetSize(targetW, targetH)
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    // Never accept a partially decoded (truncated/corrupt) image as evidence.
                    decoder.setOnPartialImageListener { false }
                }
            }
            val decoded = imageDecoderResult.getOrNull()
            if (decoded != null) {
                // Defensive: if a platform decoder did not orient the pixels as expected, the aspect ratio
                // would not match; discard and use the explicit rotate-then-scale path instead.
                if (decoded.width == targetW && decoded.height == targetH) return decoded
                decoded.recycle()
            } else if (imageDecoderResult.exceptionOrNull() is OutOfMemoryError) {
                throw imageDecoderResult.exceptionOrNull()!!
            }
        }

        return decodeWithBitmapFactoryBounded(sourceFile, origWidth, origHeight, orientation)
    }

    private fun decodeWithBitmapFactoryBounded(
        sourceFile: File,
        origWidth: Int,
        origHeight: Int,
        orientation: Int
    ): Bitmap {
        val sampleSize = calculateSampleSize(origWidth, origHeight, MAX_DIMENSION_PX, MAX_DECODE_PIXELS)
        val decoded = try {
            BitmapFactory.decodeFile(
                sourceFile.absolutePath,
                BitmapFactory.Options().apply {
                    inSampleSize = sampleSize
                    inPreferredConfig = Bitmap.Config.ARGB_8888
                }
            )
        } catch (_: OutOfMemoryError) {
            // Fall back to halved color depth (2 bytes/pixel) and double sample size on constrained RAM
            BitmapFactory.decodeFile(
                sourceFile.absolutePath,
                BitmapFactory.Options().apply {
                    inSampleSize = sampleSize * 2
                    inPreferredConfig = Bitmap.Config.RGB_565
                }
            )
        } ?: throw IllegalArgumentException("Failed to decode captured image")

        val oriented = try {
            applyExifOrientation(decoded, orientation)
        } catch (t: Throwable) {
            decoded.recycle()
            throw t
        }
        if (oriented !== decoded) decoded.recycle()

        val scaled = try {
            scaleWithinBounds(oriented, MAX_DIMENSION_PX)
        } catch (t: Throwable) {
            oriented.recycle()
            throw t
        }
        if (scaled !== oriented) oriented.recycle()
        return scaled
    }

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> { matrix.setRotate(180f); matrix.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_TRANSPOSE -> { matrix.setRotate(90f); matrix.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> { matrix.setRotate(-90f); matrix.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }

    private fun scaleWithinBounds(bitmap: Bitmap, maxDim: Int): Bitmap {
        val w = bitmap.width
        val h = bitmap.height
        if (w <= maxDim && h <= maxDim) return bitmap
        val (newW, newH) = computeTargetDimensions(w, h, maxDim)
        return Bitmap.createScaledBitmap(bitmap, newW, newH, true)
    }

    private fun writeExifMetadata(targetFile: File, reading: GpsReading?, capturedAtMillis: Long) {
        val exif = ExifInterface(targetFile.absolutePath)
        val exifStamp = SimpleDateFormat("yyyy:MM:dd HH:mm:ss", Locale.US).format(Date(capturedAtMillis))
        val tzOffset = SimpleDateFormat("XXX", Locale.US).format(Date(capturedAtMillis))
        exif.setAttribute(ExifInterface.TAG_DATETIME_ORIGINAL, exifStamp)
        exif.setAttribute(ExifInterface.TAG_DATETIME_DIGITIZED, exifStamp)
        exif.setAttribute(ExifInterface.TAG_DATETIME, exifStamp)
        exif.setAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL, tzOffset)
        // Orientation is already applied to the pixels; an explicit NORMAL tag stops viewers rotating again.
        exif.setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL.toString())
        if (reading != null && reading.isAcceptable) {
            val loc = Location("fused").apply {
                latitude = reading.latitude
                longitude = reading.longitude
                accuracy = reading.accuracyMeters
                time = reading.timestamp
            }
            exif.setGpsInfo(loc)
        }
        exif.saveAttributes()
    }
}

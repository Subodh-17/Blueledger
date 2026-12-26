package org.bluecarbon.mrv.data.repository

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import org.bluecarbon.mrv.data.db.EvidenceDao
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.RecordDao
import org.bluecarbon.mrv.util.CryptoUtils
import org.bluecarbon.mrv.util.ImageEvidenceHelper
import org.bluecarbon.mrv.util.LocationHelper
import java.io.File
import java.util.UUID

class EvidenceRepository(
    private val evidenceDao: EvidenceDao,
    private val recordDao: RecordDao? = null,
    private val currentUserIdProvider: () -> String? = { null }
) {
    fun getEvidenceForRecord(
        localRecordId: String,
        ownerUserId: String? = currentUserIdProvider()
    ): Flow<List<LocalEvidence>> {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) return flowOf(emptyList())
        return evidenceDao.getEvidenceForRecordForOwner(localRecordId, verifiedOwnerId)
    }

    suspend fun attachEvidence(
        localRecordId: String,
        file: File,
        kind: String = "FIELD_PHOTO",
        captureDate: String,
        latitude: Double,
        longitude: Double,
        accuracyMeters: Float,
        ownerUserId: String? = currentUserIdProvider()
    ): LocalEvidence {
        val verifiedOwnerId = ownerUserId?.trim().orEmpty()
        if (verifiedOwnerId.isBlank()) {
            throw SecurityException("Authenticated user identity required to attach evidence.")
        }
        if (recordDao != null) {
            val parent = recordDao.getRecordByIdForOwner(localRecordId, verifiedOwnerId)
                ?: throw SecurityException("Target monitoring record is unavailable or belongs to another user.")
            require(parent.ownerUserId == verifiedOwnerId)
        }

        require(file.exists() && file.length() > 0L) { "Evidence image file does not exist or is empty" }
        require(file.length() <= ImageEvidenceHelper.MAX_IMAGE_BYTES) { "Evidence image exceeds size limit" }
        require(latitude.isFinite() && longitude.isFinite() && latitude in -90.0..90.0 && longitude in -180.0..180.0) {
            "Invalid GPS coordinates"
        }
        require(accuracyMeters.isFinite() && accuracyMeters > 0f && accuracyMeters <= LocationHelper.MAX_ACCURACY_M) {
            "Valid GPS accuracy (<= ${LocationHelper.MAX_ACCURACY_M}m) is required"
        }

        val mime = when {
            file.name.endsWith(".png", true) -> "image/png"
            file.name.endsWith(".webp", true) -> "image/webp"
            else -> "image/jpeg"
        }
        if (mime == "image/jpeg") {
            require(ImageEvidenceHelper.hasCompleteJpegStructure(file)) { "Evidence file is not a complete JPEG (invalid signature or truncated)" }
        }

        val sha = CryptoUtils.sha256(file)
        require(SHA256_REGEX.matches(sha)) { "Invalid computed SHA-256 digest" }

        // Attaching the same image twice to one record would create two queue rows for one file;
        // the backend rejects the second upload as a duplicate. Return the existing row instead.
        evidenceDao.findBySha(localRecordId, sha)?.let { existing ->
            if (existing.ownerUserId != verifiedOwnerId) {
                throw SecurityException("Evidence ownership mismatch")
            }
            return existing
        }

        val evidence = LocalEvidence(
            id = UUID.randomUUID().toString(),
            localRecordId = localRecordId,
            ownerUserId = verifiedOwnerId,
            filePath = file.absolutePath,
            fileName = file.name,
            mimeType = mime,
            sha256 = sha,
            kind = kind,
            latitude = latitude,
            longitude = longitude,
            accuracyMeters = accuracyMeters,
            captureDate = captureDate,
            syncStatus = "PENDING_UPLOAD"
        )
        evidenceDao.insertEvidence(evidence)
        return evidence
    }

    companion object {
        private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")
    }
}

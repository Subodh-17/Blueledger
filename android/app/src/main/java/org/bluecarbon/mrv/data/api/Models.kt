package org.bluecarbon.mrv.data.api

import com.google.gson.annotations.SerializedName

// ── Auth Models ─────────────────────────────────────────────────────────────
data class LoginRequest(
    val email: String,
    val password: String
)

data class LoginResponse(
    val token: String,
    val user: UserDto
)

data class UserDto(
    val id: String,
    val email: String,
    val name: String,
    val role: String,
    val organizationId: String?
)

data class AuthMeResponse(
    val user: UserDto
)

data class LogoutResponse(
    val ok: Boolean
)

// ── Project Models ──────────────────────────────────────────────────────────
data class ProjectListResponse(
    val projects: List<ProjectDto>
)

data class ProjectDto(
    val id: String,
    val code: String,
    val name: String,
    @SerializedName("ecosystem_type") val ecosystemType: String,
    @SerializedName("climate_region") val climateRegion: String?,
    @SerializedName("boundary_geojson") val boundaryGeoJson: Any?,
    val status: String
)

// ── Record Models ───────────────────────────────────────────────────────────
data class CreateRecordRequest(
    val projectId: String,
    val activityType: String = "MONITORING_SURVEY",
    val activityDate: String,
    val areaHa: Double,
    val latitude: Double? = null,
    val longitude: Double? = null,
    val locationAccuracyM: Float? = null,
    val ecosystemType: String,
    val methodologyVersion: String,
    val measurements: Map<String, Any>,
    val observations: String?,
    val clientRef: String? = null
)

data class RecordResponse(
    val record: RecordDto
)

data class RecordListResponse(
    val records: List<RecordDto>
)

data class RecordDto(
    val id: String,
    @SerializedName("project_id") val projectId: String,
    val code: String?,
    val status: String,
    @SerializedName("activity_date") val activityDate: String,
    @SerializedName("area_ha") val areaHa: Double,
    @SerializedName("submitted_by") val submittedBy: String? = null,
    @SerializedName("client_ref") val clientRef: String? = null,
    @SerializedName("location_accuracy_m") val locationAccuracyM: Double? = null
)

data class SubmitRecordResponse(
    val record: RecordDto,
    val message: String?
)

// ── Evidence Models ─────────────────────────────────────────────────────────
data class EvidenceUploadResponse(
    val evidence: EvidenceDto
)

// The backend sends integer ids; Gson reads them into these String fields. record_id is null for
// evidence not attached to a record, and sha256 is null for reference-only evidence.
data class EvidenceDto(
    val id: String,
    @SerializedName("project_id") val projectId: String?,
    @SerializedName("record_id") val recordId: String?,
    val kind: String?,
    val sha256: String?,
    @SerializedName("ipfs_cid") val ipfsCid: String?,
    @SerializedName("ipfs_status") val ipfsStatus: String?,
    @SerializedName("scan_status") val scanStatus: String?,
    val latitude: String? = null,
    val longitude: String? = null
)

/** GET /api/evidence response: `{ evidence: [...], pagination: {...} }`. */
data class EvidenceListResponse(
    val evidence: List<EvidenceDto>
)

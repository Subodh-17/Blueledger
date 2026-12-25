package org.bluecarbon.mrv

import com.google.gson.Gson
import org.bluecarbon.mrv.data.api.CreateRecordRequest
import org.bluecarbon.mrv.data.api.EvidenceUploadResponse
import org.bluecarbon.mrv.data.api.LoginRequest
import org.bluecarbon.mrv.data.api.RecordResponse
import org.bluecarbon.mrv.data.api.UserDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelsSerializationTest {

    private val gson = Gson()

    @Test
    fun loginRequest_serializesCorrectly() {
        val req = LoginRequest("field@example.com", "Password123!")
        val json = gson.toJson(req)
        assertTrue(json.contains("\"email\":\"field@example.com\""))
        assertTrue(json.contains("\"password\":\"Password123!\""))
    }

    @Test
    fun userDto_deserializesCamelCaseOrganizationId() {
        val json = """{"id":7,"name":"Officer","email":"f@example.com","role":"FIELD_USER","organizationId":3}"""
        val user = gson.fromJson(json, UserDto::class.java)
        assertEquals("7", user.id)
        assertEquals("3", user.organizationId)
    }

    @Test
    fun createRecordRequest_serializesBackendSchemaProperly() {
        val req = CreateRecordRequest(
            projectId = "12",
            activityType = "MONITORING_SURVEY",
            activityDate = "2026-10-26",
            areaHa = 15.5,
            latitude = 16.9004,
            longitude = 82.2004,
            locationAccuracyM = 5.0f,
            ecosystemType = "MANGROVE",
            methodologyVersion = "IPCC-WS2013-T1-v1",
            measurements = mapOf("canopy_cover_pct" to 52.0, "seedlings_planted" to 1000),
            observations = "Test survey",
            clientRef = "andr_1234567890"
        )
        val json = gson.toJson(req)
        assertTrue(json.contains("\"projectId\":\"12\""))
        assertTrue(json.contains("\"activityType\":\"MONITORING_SURVEY\""))
        assertTrue(json.contains("\"observations\":\"Test survey\""))
        assertTrue(json.contains("\"clientRef\":\"andr_1234567890\""))
        assertTrue(json.contains("\"latitude\":16.9004"))
        assertTrue(json.contains("\"canopy_cover_pct\":52.0"))
        assertTrue(json.contains("\"methodologyVersion\":\"IPCC-WS2013-T1-v1\""))
    }

    @Test
    fun backendRecordAndEvidenceResponses_deserializeSnakeCaseAndNumericFields() {
        val recJson = """
            {"record":{"id":101,"project_id":7,"code":"MR-00101","status":"SUBMITTED",
            "activity_date":"2026-12-04T00:00:00.000Z","area_ha":"5.50","submitted_by":3,
            "client_ref":"andr_abc123","location_accuracy_m":"3.50"}}
        """.trimIndent()
        val recResp = gson.fromJson(recJson, RecordResponse::class.java)
        assertEquals("101", recResp.record.id)
        assertEquals("7", recResp.record.projectId)
        assertEquals("SUBMITTED", recResp.record.status)
        assertEquals("3", recResp.record.submittedBy)
        assertEquals("andr_abc123", recResp.record.clientRef)
        assertEquals(3.5, recResp.record.locationAccuracyM!!, 0.01)

        val evJson = """
            {"evidence":{"id":201,"project_id":7,"record_id":101,"kind":"FIELD_PHOTO",
            "sha256":"${"a".repeat(64)}","ipfs_cid":"bafybeig","ipfs_status":"PINNED",
            "scan_status":"CLEAN","latitude":"16.900400","longitude":"82.200400"}}
        """.trimIndent()
        val evResp = gson.fromJson(evJson, EvidenceUploadResponse::class.java)
        assertEquals("201", evResp.evidence.id)
        assertEquals("101", evResp.evidence.recordId)
        assertEquals("a".repeat(64), evResp.evidence.sha256)
        assertEquals("16.900400", evResp.evidence.latitude)
    }
}

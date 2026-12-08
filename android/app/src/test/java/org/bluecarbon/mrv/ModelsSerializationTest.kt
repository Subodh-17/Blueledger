package org.bluecarbon.mrv

import com.google.gson.Gson
import com.google.gson.JsonParser
import org.bluecarbon.mrv.data.api.CreateRecordRequest
import org.bluecarbon.mrv.data.api.LoginRequest
import org.bluecarbon.mrv.data.api.ProjectDto
import org.bluecarbon.mrv.data.api.UserDto
import org.bluecarbon.mrv.data.db.LocalEvidence
import org.bluecarbon.mrv.data.db.LocalRecord
import org.bluecarbon.mrv.sync.SyncPayloads
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
    fun userDto_deserializesCamelCaseOrganizationIdFromBackendUserOut() {
        val backendJson = """
            {
              "id": 7,
              "name": "Field Officer",
              "email": "field@example.com",
              "role": "FIELD_USER",
              "organizationId": 3,
              "organization": "Sundarbans Collective",
              "wallet": "0x0000000000000000000000000000000000000007"
            }
        """.trimIndent()

        val user = gson.fromJson(backendJson, UserDto::class.java)
        assertEquals("7", user.id)
        assertEquals("3", user.organizationId)
        assertEquals("FIELD_USER", user.role)
        assertEquals("Sundarbans Collective", user.organization)
    }

    @Test
    fun projectDto_deserializesBackendGeometryColumn() {
        val backendJson = """
            {
              "id": 2,
              "code": "BCP-0002",
              "name": "Pichavaram Plot",
              "ecosystem_type": "MANGROVE",
              "climate_region": "TROPICAL_WET",
              "geometry": { "type": "Polygon", "coordinates": [[[79.77, 11.42], [79.78, 11.42], [79.78, 11.43], [79.77, 11.42]]] },
              "status": "ACTIVE"
            }
        """.trimIndent()

        val project = gson.fromJson(backendJson, ProjectDto::class.java)
        assertEquals("2", project.id)
        assertEquals("MANGROVE", project.ecosystemType)
        assertTrue(project.boundaryGeoJson != null)
    }

    @Test
    fun createRecordRequest_matchesLiveBackendContractFields() {
        val req = CreateRecordRequest(
            projectId = "12",
            activityType = "MONITORING_SURVEY",
            activityDate = "2026-10-26",
            latitude = 21.9497,
            longitude = 89.1833,
            locationAccuracyM = 4.5f,
            areaHa = 15.5,
            observations = "Healthy mangrove regeneration",
            measurements = mapOf("canopy_cover_pct" to 52.0, "seedlings_planted" to 1000),
            clientRef = "550e8400-e29b-41d4-a716-446655440000"
        )
        val obj = JsonParser.parseString(gson.toJson(req)).asJsonObject
        assertEquals("12", obj.get("projectId").asString)
        assertEquals("MONITORING_SURVEY", obj.get("activityType").asString)
        assertEquals("2026-10-26", obj.get("activityDate").asString)
        assertEquals(21.9497, obj.get("latitude").asDouble, 1e-6)
        assertEquals(89.1833, obj.get("longitude").asDouble, 1e-6)
        assertEquals(4.5, obj.get("locationAccuracyM").asDouble, 1e-4)
        assertEquals(15.5, obj.get("areaHa").asDouble, 1e-6)
        assertEquals("Healthy mangrove regeneration", obj.get("observations").asString)
        assertEquals("550e8400-e29b-41d4-a716-446655440000", obj.get("clientRef").asString)
        assertEquals(52.0, obj.getAsJsonObject("measurements").get("canopy_cover_pct").asDouble, 1e-6)
        assertFalse(obj.has("ecosystemType"))
        assertFalse(obj.has("methodologyVersion"))
        assertFalse(obj.has("notes"))
    }

    @Test
    fun syncPayloads_usesLocalIdAsClientRefAndFallsBackToEvidenceGeotag() {
        val localId = "550e8400-e29b-41d4-a716-446655440001"
        val record = LocalRecord(
            localId = localId,
            projectId = "4",
            projectCode = "BCP-0004",
            activityType = "PLANTING",
            activityDate = "2026-10-26",
            latitude = null,
            longitude = null,
            locationAccuracyM = null,
            areaHa = 6.25,
            ecosystemType = "MANGROVE",
            methodologyVersion = "IPCC-WS2013-T1-v1",
            measurementsJson = """{"canopy_cover_pct":40.0}""",
            notes = "Plot A planted",
            syncStatus = "SYNC_PENDING"
        )
        val evidence = listOf(
            LocalEvidence(
                id = "ev-1",
                localRecordId = localId,
                filePath = "/tmp/photo.png",
                fileName = "photo.png",
                mimeType = "image/png",
                sha256 = "abc",
                kind = "FIELD_PHOTO",
                latitude = 11.425,
                longitude = 79.776,
                accuracyMeters = 6.0f,
                captureDate = "2026-10-26",
                syncStatus = "PENDING_UPLOAD"
            )
        )

        val payload = SyncPayloads.buildCreateRecordRequest(record, evidence, gson)
        assertEquals(localId, payload.clientRef)
        assertEquals("PLANTING", payload.activityType)
        assertEquals("Plot A planted", payload.observations)
        assertEquals(11.425, payload.latitude!!, 1e-6)
        assertEquals(79.776, payload.longitude!!, 1e-6)
        assertEquals(6.0f, payload.locationAccuracyM!!, 1e-4f)
    }
}

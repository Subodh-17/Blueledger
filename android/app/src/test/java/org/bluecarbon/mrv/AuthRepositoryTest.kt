package org.bluecarbon.mrv

import kotlinx.coroutines.test.runTest
import okhttp3.MultipartBody
import okhttp3.RequestBody
import org.bluecarbon.mrv.data.api.*
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.data.repository.AuthStorage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import retrofit2.Response

class AuthRepositoryTest {

    private class FakeAuthStorage(
        override val isAvailable: Boolean,
        private val failWrites: Boolean = false
    ) : AuthStorage {
        private val values = mutableMapOf<String, String?>()

        override fun getString(key: String): String? = values[key]

        override fun saveUserSession(token: String, user: UserDto): Boolean {
            if (!isAvailable || failWrites) return false
            values["jwt_token"] = token
            values["user_id"] = user.id
            values["user_email"] = user.email
            values["user_name"] = user.name
            values["user_role"] = user.role
            values["user_org_id"] = user.organizationId
            values["user_org_name"] = user.organization
            return true
        }

        override fun clear() {
            values.clear()
        }
    }

    private class FakeLoginApi(var loginCalls: Int = 0) : MrvApiService {
        override suspend fun login(request: LoginRequest): Response<LoginResponse> {
            loginCalls++
            return Response.success(
                LoginResponse(
                    token = "jwt-secret-token",
                    user = UserDto(
                        id = "9",
                        email = request.email,
                        name = "Field Collector",
                        role = "FIELD_USER",
                        organizationId = "4",
                        organization = "Delta Trust"
                    )
                )
            )
        }

        override suspend fun getProjects(): Response<ProjectListResponse> =
            throw UnsupportedOperationException()

        override suspend fun createRecord(request: CreateRecordRequest): Response<RecordResponse> =
            throw UnsupportedOperationException()

        override suspend fun uploadEvidence(
            file: MultipartBody.Part,
            projectId: RequestBody,
            recordId: RequestBody,
            kind: RequestBody,
            captureDate: RequestBody,
            latitude: RequestBody?,
            longitude: RequestBody?,
            altitudeM: RequestBody?,
            platform: RequestBody?,
            notes: RequestBody?
        ): Response<EvidenceUploadResponse> = throw UnsupportedOperationException()

        override suspend fun submitRecord(recordId: String): Response<SubmitRecordResponse> =
            throw UnsupportedOperationException()

        override suspend fun checkHealth(): Response<Map<String, Any>> =
            throw UnsupportedOperationException()
    }

    @Test
    fun authRepository_failsClosedWhenEncryptedStorageUnavailable() = runTest {
        val api = FakeLoginApi()
        val repo = AuthRepository(FakeAuthStorage(isAvailable = false), api)

        assertFalse(repo.isSecureStorageAvailable)
        assertFalse(repo.isLoggedIn)
        assertNull(repo.getToken())

        val result = repo.login("field@example.com", "StrongPass!123")
        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is SecurityException)
        assertEquals(0, api.loginCalls)
        assertNull(repo.getToken())
        assertNull(repo.currentUser.value)
    }

    @Test
    fun authRepository_failsClosedWhenEncryptedWriteFails() = runTest {
        val api = FakeLoginApi()
        val repo = AuthRepository(FakeAuthStorage(isAvailable = true, failWrites = true), api)

        val result = repo.login("field@example.com", "StrongPass!123")
        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is SecurityException)
        assertNull(repo.getToken())
        assertNull(repo.currentUser.value)
    }

    @Test
    fun authRepository_persistsAndClearsSessionWithOrganizationId() = runTest {
        val api = FakeLoginApi()
        val repo = AuthRepository(FakeAuthStorage(isAvailable = true), api)

        val result = repo.login("field@example.com", "StrongPass!123")
        assertTrue(result.isSuccess)
        assertEquals("jwt-secret-token", repo.getToken())
        assertEquals("4", repo.currentUser.value?.organizationId)

        repo.logout()
        assertFalse(repo.isLoggedIn)
        assertNull(repo.getToken())
        assertNull(repo.currentUser.value)
    }
}

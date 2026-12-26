package org.bluecarbon.mrv

import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.bluecarbon.mrv.data.api.AuthInterceptor
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.UserDto
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.data.repository.SecureCredentialStore
import org.bluecarbon.mrv.data.repository.SecureStorageUnavailableException
import org.junit.After
import org.junit.Before
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

private class FakeSecureStore(
    var available: Boolean = true,
    var errorMsg: String? = null,
    var failOnWrite: Boolean = false
) : SecureCredentialStore {
    var storedToken: String? = null
    var storedUser: UserDto? = null
    var clearCount = 0

    override fun isAvailable(): Boolean = available
    override fun lastSecurityError(): String? = errorMsg
    override fun getToken(): String? = if (available) storedToken else null
    override fun getUser(): UserDto? = if (available) storedUser else null
    override fun putSession(token: String, user: UserDto) {
        if (!available || failOnWrite) {
            throw SecureStorageUnavailableException(errorMsg ?: "Keystore write unavailable")
        }
        storedToken = token
        storedUser = user
    }
    override fun clear() {
        clearCount++
        storedToken = null
        storedUser = null
    }
}

class AuthRepositoryTest {

    private lateinit var server: MockWebServer
    private lateinit var api: MrvApiService
    private lateinit var store: FakeSecureStore

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = FakeSecureStore()
        val client = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor(tokenProvider = { store.getToken() }))
            .build()
        api = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .client(client)
            .addConverterFactory(GsonConverterFactory.create(Gson()))
            .build()
            .create(MrvApiService::class.java)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun login_storesCredentialsSecurelyAndRefreshSessionUpdatesUser() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"token":"jwt-test-token-123","user":{"id":"9","name":"Field Officer","email":"f@example.com","role":"FIELD_USER","organizationId":"4"}}""")
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"user":{"id":"9","name":"Field Officer Updated","email":"f@example.com","role":"FIELD_USER","organizationId":"4"}}""")
        )

        val repo = AuthRepository(store, api)
        val res = repo.login("f@example.com", "Strong-Pass-2026")
        assertThat(res.isSuccess).isTrue()
        assertThat(repo.isLoggedIn).isTrue()
        assertThat(store.storedToken).isEqualTo("jwt-test-token-123")
        assertThat(repo.currentUser.value?.organizationId).isEqualTo("4")

        val refreshed = repo.refreshSession()
        assertThat(refreshed.isSuccess).isTrue()
        assertThat(repo.currentUser.value?.name).isEqualTo("Field Officer Updated")
        val meReq = server.takeRequest() // login
        val meReq2 = server.takeRequest() // getMe
        assertThat(meReq.path).isEqualTo("/api/auth/login")
        assertThat(meReq2.path).isEqualTo("/api/auth/me")
        assertThat(meReq2.getHeader("Authorization")).isEqualTo("Bearer jwt-test-token-123")
    }

    @Test
    fun login_failsClosedWhenKeystoreUnavailable() = runTest {
        store.available = false
        store.errorMsg = "Android Keystore unavailable; fail-closed."
        val repo = AuthRepository(store, api)

        val res = repo.login("f@example.com", "Strong-Pass-2026")
        assertThat(res.isFailure).isTrue()
        assertThat(res.exceptionOrNull()).isInstanceOf(SecureStorageUnavailableException::class.java)
        assertThat(repo.isLoggedIn).isFalse()
        assertThat(store.storedToken).isNull()
        assertThat(server.requestCount).isEqualTo(0)
        assertThat(repo.securityNotice.value).contains("Keystore unavailable")
    }

    @Test
    fun keyInvalidationDuringWrite_clearsSessionAndFailsClosed() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"token":"jwt-test-token-123","user":{"id":"9","name":"Field Officer","email":"f@example.com","role":"FIELD_USER","organizationId":"4"}}""")
        )
        store.failOnWrite = true
        store.errorMsg = "KeyPermanentlyInvalidatedException"
        val repo = AuthRepository(store, api)

        val res = repo.login("f@example.com", "Strong-Pass-2026")
        assertThat(res.isFailure).isTrue()
        assertThat(repo.isLoggedIn).isFalse()
        assertThat(store.storedToken).isNull()
        assertThat(store.clearCount).isAtLeast(1)
    }

    @Test
    fun decryptionFailureOnRead_clearsInMemoryUserAndFailsClosed() = runTest {
        store.storedToken = "jwt-abc"
        store.storedUser = UserDto("1", "f@example.com", "Officer", "FIELD_USER", "2")
        val repo = AuthRepository(store, api)
        assertThat(repo.isLoggedIn).isTrue()

        // Simulate decryption failure clearing underlying Keystore store
        store.available = false
        store.errorMsg = "AEADBadTagException decryption failure"

        assertThat(repo.getToken()).isNull()
        assertThat(repo.isLoggedIn).isFalse()
        assertThat(repo.currentUser.value).isNull()
        assertThat(repo.securityNotice.value).contains("decryption failure")
    }

    @Test
    fun refreshSession401_andLogoutAndRevoke_clearAllCredentials() = runTest {
        store.storedToken = "jwt-active"
        store.storedUser = UserDto("1", "f@example.com", "Officer", "FIELD_USER", "2")
        val repo = AuthRepository(store, api)

        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Session revoked"}"""))
        val refreshFail = repo.refreshSession()
        assertThat(refreshFail.isFailure).isTrue()
        assertThat(repo.isLoggedIn).isFalse()
        assertThat(store.storedToken).isNull()

        // Now test explicit logoutAndRevoke
        store.storedToken = "jwt-to-revoke"
        store.storedUser = UserDto("1", "f@example.com", "Officer", "FIELD_USER", "2")
        val repo2 = AuthRepository(store, api)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))

        repo2.logoutAndRevoke()
        assertThat(repo2.isLoggedIn).isFalse()
        assertThat(store.storedToken).isNull()
        assertThat(repo2.currentUser.value).isNull()
        val req1 = server.takeRequest()
        val req2 = server.takeRequest()
        assertThat(req1.path).isEqualTo("/api/auth/me")
        assertThat(req2.path).isEqualTo("/api/auth/logout")
    }

    @Test
    fun repeatedLoginLogoutAndExpiry_incrementEpochInvokeCallbackAndIsolateSessions() = runTest {
        var invalidations = 0
        val repo = AuthRepository(store, api) { invalidations++ }

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"token":"jwt-a","user":{"id":"10","name":"Worker A","email":"a@example.com","role":"FIELD_USER","organizationId":"2"}}"""))
        assertThat(repo.login("a@example.com", "pw").isSuccess).isTrue()
        val sessionA = repo.getActiveSession()!!
        assertThat(repo.isSessionValid("10", sessionA.epoch)).isTrue()

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        repo.logoutAndRevoke()
        assertThat(invalidations).isEqualTo(1)
        assertThat(repo.isSessionValid("10", sessionA.epoch)).isFalse()
        assertThat(repo.getActiveSession()).isNull()

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"token":"jwt-b","user":{"id":"11","name":"Worker B","email":"b@example.com","role":"FIELD_USER","organizationId":"3"}}"""))
        assertThat(repo.login("b@example.com", "pw").isSuccess).isTrue()
        val sessionB = repo.getActiveSession()!!
        assertThat(sessionB.epoch).isGreaterThan(sessionA.epoch)
        assertThat(repo.isSessionValid("10", sessionA.epoch)).isFalse()
        assertThat(repo.isSessionValid("11", sessionB.epoch)).isTrue()

        // Expiry invalidates Worker B without losing epoch safety
        repo.expireSession("Expired", expectedEpoch = sessionB.epoch)
        assertThat(invalidations).isEqualTo(2)
        assertThat(repo.isSessionValid("11", sessionB.epoch)).isFalse()
    }
}

package org.bluecarbon.mrv

import android.content.Context
import android.content.SharedPreferences
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.common.truth.Truth.assertThat
import com.google.gson.Gson
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.bluecarbon.mrv.data.api.AuthInterceptor
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.repository.AuthRepository
import org.bluecarbon.mrv.data.repository.KeystoreCredentialStore
import org.bluecarbon.mrv.data.repository.SecureStorageUnavailableException
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.io.File
import java.security.GeneralSecurityException
import javax.crypto.AEADBadTagException

@RunWith(AndroidJUnit4::class)
class AuthKeystoreInstrumentedTest {

    private lateinit var context: Context
    private lateinit var server: MockWebServer
    private lateinit var api: MrvApiService
    private val testPrefsName = "mrv_secure_auth_instrumented_test"

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteSharedPreferences(testPrefsName)
        context.deleteSharedPreferences(KeystoreCredentialStore.LEGACY_FALLBACK_PREFS_NAME)
        server = MockWebServer()
        server.start()
        val client = OkHttpClient.Builder()
            .addInterceptor(AuthInterceptor(tokenProvider = { null }))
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
        context.deleteSharedPreferences(testPrefsName)
        context.deleteSharedPreferences(KeystoreCredentialStore.LEGACY_FALLBACK_PREFS_NAME)
        server.shutdown()
    }

    @Test
    fun realAndroidKeystore_encryptsTokenOnDisk_purgesLegacyFallback_andClearsOnLogout() = runBlocking {
        context.getSharedPreferences(KeystoreCredentialStore.LEGACY_FALLBACK_PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putString("jwt_token", "legacy-plaintext-jwt").commit()

        val store = KeystoreCredentialStore(context, prefsName = testPrefsName)
        assertThat(store.isAvailable()).isTrue()

        val legacyFile = File(context.applicationInfo.dataDir, "shared_prefs/${KeystoreCredentialStore.LEGACY_FALLBACK_PREFS_NAME}.xml")
        assertThat(legacyFile.exists()).isFalse()

        val secretJwt = "eyJhbGciOiJIUzI1NiJ9.realKeystorePayload.signature123456"
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"token":"$secretJwt","user":{"id":"5","name":"Coastal Officer","email":"officer@example.com","role":"FIELD_USER","organizationId":"2"}}""")
        )

        val repo = AuthRepository(store, api)
        val loginRes = repo.login("officer@example.com", "Pass-Word-2026")
        assertThat(loginRes.isSuccess).isTrue()
        assertThat(repo.isLoggedIn).isTrue()

        val encFile = File(context.applicationInfo.dataDir, "shared_prefs/$testPrefsName.xml")
        assertThat(encFile.exists()).isTrue()
        val rawXml = encFile.readText()
        assertThat(rawXml).doesNotContain(secretJwt)
        assertThat(rawXml).doesNotContain("officer@example.com")

        val store2 = KeystoreCredentialStore(context, prefsName = testPrefsName)
        val repo2 = AuthRepository(store2, api)
        assertThat(repo2.isLoggedIn).isTrue()
        assertThat(repo2.getToken()).isEqualTo(secretJwt)
        assertThat(repo2.currentUser.value?.organizationId).isEqualTo("2")

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        repo2.logoutAndRevoke()
        assertThat(repo2.isLoggedIn).isFalse()
        assertThat(repo2.getToken()).isNull()
        assertThat(legacyFile.exists()).isFalse()
    }

    @Test
    fun corruptedCiphertext_atOpenOrReadTime_andKeystoreUnavailable_failClosedWithoutPlaintextFallback() = runBlocking {
        // 1. Corrupt ciphertext at open time -> wipes corrupted store and recovers empty store safely
        var attempts = 0
        val recoveringStore = KeystoreCredentialStore(context, prefsName = testPrefsName) { ctx, name ->
            attempts++
            if (attempts == 1) throw AEADBadTagException("Simulated key invalidation / tampered ciphertext")
            KeystoreCredentialStore.openEncryptedPrefs(ctx, name)
        }
        assertThat(recoveringStore.isAvailable()).isTrue()
        assertThat(recoveringStore.getToken()).isNull()
        assertThat(recoveringStore.lastSecurityError()).contains("invalidated or corrupted")

        // 2. Corrupt ciphertext detected at getString read time (after store opened cleanly!) -> purges & fails closed
        var throwOnRead = true
        val readCorruptedStore = KeystoreCredentialStore(context, prefsName = testPrefsName) { ctx, name ->
            val realPrefs = KeystoreCredentialStore.openEncryptedPrefs(ctx, name)
            object : SharedPreferences by realPrefs {
                override fun getString(key: String?, defValue: String?): String? {
                    if (throwOnRead) throw SecurityException("AEAD read tamper", AEADBadTagException("Bad GCM tag on getString"))
                    return realPrefs.getString(key, defValue)
                }
            }
        }
        assertThat(readCorruptedStore.getToken()).isNull()
        assertThat(readCorruptedStore.lastSecurityError()).contains("Keystore key invalidated or credential decryption failed")
        throwOnRead = false

        // 3. Permanent Keystore failure fails closed and refuses login without creating fallback file
        val brokenStore = KeystoreCredentialStore(context, prefsName = testPrefsName) { _, _ ->
            throw GeneralSecurityException("Hardware Keystore locked/unavailable")
        }
        assertThat(brokenStore.isAvailable()).isFalse()

        val repoBroken = AuthRepository(brokenStore, api)
        val denied = repoBroken.login("officer@example.com", "Pass-Word-2026")
        assertThat(denied.isFailure).isTrue()
        assertThat(denied.exceptionOrNull()).isInstanceOf(SecureStorageUnavailableException::class.java)

        val fallbackFile = File(context.applicationInfo.dataDir, "shared_prefs/${KeystoreCredentialStore.LEGACY_FALLBACK_PREFS_NAME}.xml")
        assertThat(fallbackFile.exists()).isFalse()
    }
}

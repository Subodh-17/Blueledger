package org.bluecarbon.mrv.data.repository

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyPermanentlyInvalidatedException
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.bluecarbon.mrv.data.api.UserDto
import java.io.File
import java.security.GeneralSecurityException
import javax.crypto.AEADBadTagException

class SecureStorageUnavailableException(message: String, cause: Throwable? = null) :
    SecurityException(message, cause)

interface SecureCredentialStore {
    fun isAvailable(): Boolean
    fun lastSecurityError(): String?
    fun getToken(): String?
    fun getUser(): UserDto?
    fun putSession(token: String, user: UserDto)
    fun clear()
}

/**
 * Fail-closed credential storage backed strictly by Android Keystore AES-256-GCM MasterKey
 * and EncryptedSharedPreferences (AES256_SIV keys + AES256_GCM values).
 *
 * Plaintext fallback is explicitly prohibited: if Keystore initialization or decryption fails,
 * corrupted ciphertext is purged and credentials remain unreadable/unwritable until Keystore recovers.
 */
class KeystoreCredentialStore(
    private val context: Context,
    private val prefsName: String = SECURE_PREFS_NAME,
    private val opener: (Context, String) -> SharedPreferences = ::openEncryptedPrefs
) : SecureCredentialStore {

    @Volatile
    private var prefs: SharedPreferences? = null

    @Volatile
    private var lastError: String? = null

    init {
        purgeLegacyPlaintextPrefs()
        initializeEncryptedStore()
    }

    private fun purgeLegacyPlaintextPrefs() {
        runCatching { context.deleteSharedPreferences(LEGACY_FALLBACK_PREFS_NAME) }
        runCatching {
            val file = File(context.applicationInfo.dataDir, "shared_prefs/$LEGACY_FALLBACK_PREFS_NAME.xml")
            if (file.exists()) file.delete()
        }
    }

    private fun purgeEncryptedPrefsFiles() {
        runCatching { context.deleteSharedPreferences(prefsName) }
        runCatching {
            val file = File(context.applicationInfo.dataDir, "shared_prefs/$prefsName.xml")
            if (file.exists()) file.delete()
        }
    }

    private fun initializeEncryptedStore() {
        try {
            prefs = opener(context, prefsName)
            lastError = null
        } catch (e: Exception) {
            if (isKeyInvalidationOrTamper(e)) {
                // Corrupted/invalidated ciphertext must be wiped; never degrade to plaintext.
                purgeEncryptedPrefsFiles()
                try {
                    prefs = opener(context, prefsName)
                    lastError = "Previous encrypted session was invalidated or corrupted and cleared. Please sign in again."
                    return
                } catch (retryEx: Exception) {
                    prefs = null
                    lastError = "Android Keystore unavailable; credential storage is disabled (fail-closed)."
                    return
                }
            }
            prefs = null
            lastError = "Android Keystore unavailable; credential storage is disabled (fail-closed)."
        }
    }

    override fun isAvailable(): Boolean = prefs != null

    override fun lastSecurityError(): String? = lastError

    override fun getToken(): String? {
        val store = prefs ?: return null
        return try {
            store.getString(KEY_JWT_TOKEN, null)?.takeIf { it.isNotBlank() }
        } catch (e: Exception) {
            handleReadFailure(e)
            null
        }
    }

    override fun getUser(): UserDto? {
        val store = prefs ?: return null
        return try {
            val id = store.getString(KEY_USER_ID, null)
            val email = store.getString(KEY_USER_EMAIL, null)
            if (id.isNullOrBlank() || email.isNullOrBlank()) return null
            UserDto(
                id = id,
                email = email,
                name = store.getString(KEY_USER_NAME, null) ?: "",
                role = store.getString(KEY_USER_ROLE, null) ?: "FIELD_USER",
                organizationId = store.getString(KEY_USER_ORG_ID, null)
            )
        } catch (e: Exception) {
            handleReadFailure(e)
            null
        }
    }

    override fun putSession(token: String, user: UserDto) {
        val store = prefs ?: throw SecureStorageUnavailableException(
            lastError ?: "Android Keystore unavailable; refusing to persist credentials unencrypted."
        )
        try {
            val committed = store.edit()
                .putString(KEY_JWT_TOKEN, token)
                .putString(KEY_USER_ID, user.id)
                .putString(KEY_USER_EMAIL, user.email)
                .putString(KEY_USER_NAME, user.name)
                .putString(KEY_USER_ROLE, user.role)
                .putString(KEY_USER_ORG_ID, user.organizationId)
                .commit()
            if (!committed) {
                throw SecureStorageUnavailableException("Failed to commit session to Android Keystore storage.")
            }
            lastError = null
        } catch (e: SecureStorageUnavailableException) {
            throw e
        } catch (e: Exception) {
            handleReadFailure(e)
            throw SecureStorageUnavailableException("Android Keystore write failed; refusing plaintext storage.", e)
        }
    }

    override fun clear() {
        try {
            prefs?.edit()?.clear()?.commit()
        } catch (_: Exception) {
            purgeEncryptedPrefsFiles()
            initializeEncryptedStore()
        }
        purgeLegacyPlaintextPrefs()
    }

    private fun handleReadFailure(e: Exception) {
        purgeEncryptedPrefsFiles()
        prefs = null
        lastError = if (isKeyInvalidationOrTamper(e)) {
            "Keystore key invalidated or credential decryption failed; session cleared."
        } else {
            "Encrypted credential read failed; session cleared."
        }
        // Re-attempt clean encrypted storage creation; remains null if Keystore itself is broken.
        try {
            prefs = opener(context, prefsName)
        } catch (_: Exception) {
            prefs = null
        }
    }

    companion object {
        const val SECURE_PREFS_NAME = "mrv_secure_auth_prefs"
        const val LEGACY_FALLBACK_PREFS_NAME = "mrv_fallback_auth_prefs"

        private const val KEY_JWT_TOKEN = "jwt_token"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_USER_EMAIL = "user_email"
        private const val KEY_USER_NAME = "user_name"
        private const val KEY_USER_ROLE = "user_role"
        private const val KEY_USER_ORG_ID = "user_org_id"

        fun openEncryptedPrefs(context: Context, prefsName: String): SharedPreferences {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            return EncryptedSharedPreferences.create(
                context,
                prefsName,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        }

        private fun isKeyInvalidationOrTamper(e: Throwable): Boolean {
            var cur: Throwable? = e
            while (cur != null) {
                if (cur is KeyPermanentlyInvalidatedException ||
                    cur is AEADBadTagException ||
                    cur is GeneralSecurityException
                ) {
                    return true
                }
                cur = cur.cause
            }
            return false
        }
    }
}

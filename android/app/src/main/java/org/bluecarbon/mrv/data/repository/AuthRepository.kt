package org.bluecarbon.mrv.data.repository

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.bluecarbon.mrv.data.api.LoginRequest
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.UserDto

internal interface AuthStorage {
    val isAvailable: Boolean
    fun getString(key: String): String?
    fun saveUserSession(token: String, user: UserDto): Boolean
    fun clear()
}

private class EncryptedAuthStorage(context: Context) : AuthStorage {
    private val prefs: SharedPreferences? = run {
        // Purge any legacy unencrypted fallback file created by earlier versions.
        try {
            context.deleteSharedPreferences("mrv_fallback_auth_prefs")
        } catch (_: Exception) {
        }

        try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()

            EncryptedSharedPreferences.create(
                context,
                "mrv_secure_auth_prefs",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (_: Exception) {
            // Fail closed: never fall back to plaintext SharedPreferences for JWT storage.
            null
        }
    }

    override val isAvailable: Boolean
        get() = prefs != null

    override fun getString(key: String): String? = prefs?.getString(key, null)

    override fun saveUserSession(token: String, user: UserDto): Boolean {
        val target = prefs ?: return false
        return try {
            target.edit()
                .putString("jwt_token", token)
                .putString("user_id", user.id)
                .putString("user_email", user.email)
                .putString("user_name", user.name)
                .putString("user_role", user.role)
                .putString("user_org_id", user.organizationId)
                .putString("user_org_name", user.organization)
                .commit()
        } catch (_: Exception) {
            false
        }
    }

    override fun clear() {
        try {
            prefs?.edit()?.clear()?.apply()
        } catch (_: Exception) {
        }
    }
}

class AuthRepository internal constructor(
    private val storage: AuthStorage,
    private val apiService: MrvApiService
) {
    constructor(
        context: Context,
        apiService: MrvApiService
    ) : this(EncryptedAuthStorage(context), apiService)

    private val _currentUser = MutableStateFlow<UserDto?>(null)
    val currentUser: StateFlow<UserDto?> = _currentUser.asStateFlow()

    val isSecureStorageAvailable: Boolean
        get() = storage.isAvailable

    init {
        if (storage.isAvailable) {
            val token = storage.getString("jwt_token")
            val email = storage.getString("user_email")
            val name = storage.getString("user_name")
            val role = storage.getString("user_role")
            val id = storage.getString("user_id")
            val orgId = storage.getString("user_org_id")
            val orgName = storage.getString("user_org_name")

            if (!token.isNullOrBlank() && !id.isNullOrBlank() && !email.isNullOrBlank()) {
                _currentUser.value = UserDto(
                    id = id,
                    email = email,
                    name = name ?: "",
                    role = role ?: "FIELD_USER",
                    organizationId = orgId,
                    organization = orgName
                )
            }
        }
    }

    fun getToken(): String? = if (storage.isAvailable) storage.getString("jwt_token") else null

    val isLoggedIn: Boolean
        get() = !getToken().isNullOrBlank()

    suspend fun login(email: String, pass: String): Result<UserDto> {
        if (!storage.isAvailable) {
            return Result.failure(
                SecurityException("Encrypted credential storage is unavailable; cannot sign in safely.")
            )
        }
        return try {
            val res = apiService.login(LoginRequest(email.trim(), pass))
            if (res.isSuccessful && res.body() != null) {
                val body = res.body()!!
                if (!storage.saveUserSession(body.token, body.user)) {
                    storage.clear()
                    _currentUser.value = null
                    return Result.failure(
                        SecurityException("Failed to persist session token in encrypted storage.")
                    )
                }
                _currentUser.value = body.user
                Result.success(body.user)
            } else {
                Result.failure(Exception("Authentication failed (HTTP ${res.code()})"))
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    fun logout() {
        storage.clear()
        _currentUser.value = null
    }
}

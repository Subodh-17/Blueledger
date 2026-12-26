package org.bluecarbon.mrv.data.repository

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.bluecarbon.mrv.data.api.LoginRequest
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.UserDto
import java.util.concurrent.atomic.AtomicLong

data class AuthSession(
    val user: UserDto,
    val token: String,
    val epoch: Long
)

class AuthRepository(
    private val store: SecureCredentialStore,
    private val apiService: MrvApiService,
    private val onSessionInvalidated: () -> Unit = {}
) {
    constructor(
        context: Context,
        apiService: MrvApiService,
        onSessionInvalidated: () -> Unit = {}
    ) : this(
        store = KeystoreCredentialStore(context),
        apiService = apiService,
        onSessionInvalidated = onSessionInvalidated
    )

    private val sessionLock = Any()
    private val epochCounter = AtomicLong(1L)

    private val _currentUser = MutableStateFlow<UserDto?>(null)
    val currentUser: StateFlow<UserDto?> = _currentUser.asStateFlow()

    private val _securityNotice = MutableStateFlow<String?>(null)
    val securityNotice: StateFlow<String?> = _securityNotice.asStateFlow()

    init {
        synchronized(sessionLock) {
            val token = store.getToken()
            val user = if (!token.isNullOrBlank()) store.getUser() else null
            if (!token.isNullOrBlank() && user != null && user.id.isNotBlank()) {
                _currentUser.value = user
            } else {
                _currentUser.value = null
                if (!token.isNullOrBlank() || user != null) {
                    // Partial/corrupted credential state: fail closed and clear everything.
                    store.clear()
                }
            }
            _securityNotice.value = store.lastSecurityError()
        }
    }

    val currentEpoch: Long
        get() = epochCounter.get()

    fun currentUserIdOrNull(): String? = synchronized(sessionLock) {
        _currentUser.value?.id?.takeIf { it.isNotBlank() }
    }

    fun getToken(): String? = synchronized(sessionLock) {
        val token = store.getToken()
        if (token == null && _currentUser.value != null) {
            epochCounter.incrementAndGet()
            _currentUser.value = null
            onSessionInvalidated()
        }
        // Only surface a NEW storage error; never wipe a pending notice (e.g. "session expired") on a read.
        store.lastSecurityError()?.let { _securityNotice.value = it }
        token
    }

    fun getActiveSession(): AuthSession? = synchronized(sessionLock) {
        if (!store.isAvailable()) return null
        val token = store.getToken()
        val user = store.getUser() ?: _currentUser.value
        if (token.isNullOrBlank() || user == null || user.id.isBlank()) {
            if (_currentUser.value != null) {
                epochCounter.incrementAndGet()
                _currentUser.value = null
                onSessionInvalidated()
            }
            store.lastSecurityError()?.let { _securityNotice.value = it }
            return null
        }
        if (_currentUser.value != user) {
            _currentUser.value = user
        }
        return AuthSession(user = user, token = token, epoch = epochCounter.get())
    }

    fun isSessionValid(expectedUserId: String, expectedEpoch: Long): Boolean = synchronized(sessionLock) {
        if (expectedUserId.isBlank()) return false
        if (!store.isAvailable()) return false
        if (epochCounter.get() != expectedEpoch) return false
        val current = _currentUser.value ?: return false
        if (current.id != expectedUserId) return false
        return !store.getToken().isNullOrBlank()
    }

    val isLoggedIn: Boolean
        get() = synchronized(sessionLock) {
            store.isAvailable() && !getToken().isNullOrBlank() && _currentUser.value != null
        }

    val isSecureStorageAvailable: Boolean
        get() = store.isAvailable()

    suspend fun login(email: String, pass: String): Result<UserDto> {
        if (!store.isAvailable()) {
            val msg = store.lastSecurityError()
                ?: "Android Keystore credential storage is unavailable. Sign-in disabled."
            _securityNotice.value = msg
            return Result.failure(SecureStorageUnavailableException(msg))
        }

        return try {
            val res = apiService.login(LoginRequest(email.trim(), pass))
            if (res.isSuccessful && res.body() != null) {
                val body = res.body()!!
                if (body.token.isBlank()) {
                    return Result.failure(Exception("Server returned an empty session token."))
                }
                if (body.user.id.isBlank()) {
                    return Result.failure(Exception("Server returned an invalid user profile without id."))
                }
                synchronized(sessionLock) {
                    // New epoch: any worker pinned to an earlier session fails its sessionCheck from here on.
                    // Login does not call onSessionInvalidated; sync is scheduled afresh by the caller.
                    epochCounter.incrementAndGet()
                    store.putSession(body.token, body.user)
                    _currentUser.value = body.user
                    _securityNotice.value = null
                }
                Result.success(body.user)
            } else {
                Result.failure(Exception("Authentication failed (HTTP ${res.code()})"))
            }
        } catch (e: SecureStorageUnavailableException) {
            synchronized(sessionLock) {
                epochCounter.incrementAndGet()
                store.clear()
                _currentUser.value = null
                _securityNotice.value = e.message
                onSessionInvalidated()
            }
            Result.failure(e)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Verifies the stored session against GET /api/auth/me and refreshes the cached user profile.
     * Clears local credentials immediately if the server rejects the token (401/403) or if user id changed.
     */
    suspend fun refreshSession(): Result<UserDto> {
        val snapshot = getActiveSession() ?: run {
            _currentUser.value = null
            return Result.failure(IllegalStateException("No active session"))
        }
        return try {
            val res = apiService.getMe()
            if (res.isSuccessful && res.body() != null) {
                val freshUser = res.body()!!.user
                synchronized(sessionLock) {
                    if (epochCounter.get() != snapshot.epoch) {
                        return Result.failure(IllegalStateException("Session changed during refresh"))
                    }
                    if (freshUser.id != snapshot.user.id || freshUser.id.isBlank()) {
                        clearSessionLocked("Session identity mismatch; please sign in again.")
                        return Result.failure(SecurityException("Authenticated user mismatch"))
                    }
                    store.putSession(snapshot.token, freshUser)
                    _currentUser.value = freshUser
                    _securityNotice.value = null
                }
                Result.success(freshUser)
            } else if (res.code() == 401 || res.code() == 403) {
                logout()
                Result.failure(SecurityException("Session revoked or expired (HTTP ${res.code()})"))
            } else {
                Result.failure(Exception("Session check failed (HTTP ${res.code()})"))
            }
        } catch (e: SecureStorageUnavailableException) {
            synchronized(sessionLock) {
                clearSessionLocked(e.message)
            }
            Result.failure(e)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun logoutAndRevoke() {
        val snapshot = getActiveSession()
        // Order: (1) best-effort server revocation, which needs the still-stored token; (2) local clear, which
        // bumps the session epoch, wipes the Keystore store and cancels sync via onSessionInvalidated.
        // Callers (MainActivity) cancel sync BEFORE calling this, so no worker uses the token during step (1),
        // and pinned workers abort at their next sessionCheck once the epoch changes in step (2).
        val hadToken = snapshot != null
        if (hadToken) {
            // Best-effort server-side session revocation using the outgoing token before clearing.
            runCatching { apiService.logout() }
        }
        logout()
    }

    fun logout() {
        synchronized(sessionLock) {
            clearSessionLocked(store.lastSecurityError())
        }
    }

    /**
     * Called when the server rejects the stored token outside the UI (e.g. HTTP 401 during background sync).
     * Clears the dead credentials so the UI returns to sign-in, stops pending sync work, and leaves
     * owner-scoped queued records untouched on this device.
     */
    fun expireSession(reason: String, expectedEpoch: Long? = null) {
        synchronized(sessionLock) {
            if (expectedEpoch != null && epochCounter.get() != expectedEpoch) return
            clearSessionLocked(reason)
        }
    }

    private fun clearSessionLocked(notice: String?) {
        epochCounter.incrementAndGet()
        store.clear()
        _currentUser.value = null
        _securityNotice.value = notice ?: store.lastSecurityError()
        onSessionInvalidated()
    }
}

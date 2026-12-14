# Android Fail-Closed Authentication & Keystore Security Report

**Date:** 2026-12-04  
**Scope:** Task 1 (`android/`) — Android Keystore `EncryptedSharedPreferences`, Fail-Closed Credential Handling, Session Lifecycle & Log Redaction  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  

---

## 1. Security Changes Implemented

1. **Keystore-Backed Credential Store (`android/app/src/main/java/org/bluecarbon/mrv/data/repository/SecureCredentialStore.kt`):**
   - Introduced `KeystoreCredentialStore` wrapping Jetpack Security `MasterKey` (`KeyScheme.AES256_GCM`) and `EncryptedSharedPreferences` (`AES256_SIV` key encryption, `AES256_GCM` value encryption).
   - **Zero plaintext fallback:** Removed all fallback to unencrypted `SharedPreferences`; if `MasterKey` / Keystore initialization throws `KeyPermanentlyInvalidatedException`, `AEADBadTagException`, or `GeneralSecurityException`, `SecureCredentialStore` fails closed (clears unreadable encrypted preference state without falling back to plaintext storage and records an unavailable security notice).
   - **Legacy plaintext purge:** Automatically deletes any legacy `mrv_fallback_auth_prefs` preferences file on startup so old plaintext credentials cannot linger on upgraded devices.

2. **Auth Session Lifecycle (`AuthRepository.kt`, `MrvApiService.kt`, `Models.kt`, `LoginScreen.kt`, `ProjectListScreen.kt`, `MainActivity.kt`):**
   - Added backend-aligned endpoints:
     - `GET api/auth/me` (`AuthMeResponse`)
     - `POST api/auth/logout` (`LogoutResponse`)
   - Added `AuthRepository.refreshSession()` called from `MainActivity` startup when `authRepo.isLoggedIn` is true, clearing local session credentials if the server rejects the token (e.g., `401`) and returning to `login`.
   - *(2026-12-04, independent-review finding F-03)* A `401` during background sync no longer fails queued data. `SyncWorker` leaves the queue untouched and calls `AuthRepository.expireSession(reason)`, which clears the credentials and sets a sign-in notice. `MainActivity` observes `currentUser` and returns to `login` at any point, and a successful login triggers an immediate sync. Queued records stay on the device; until F-10 is fixed, they will upload under whichever user signs in next.
   - Added `AuthRepository.logoutAndRevoke()` wired to Sign Out on `ProjectListScreen` and `MainActivity`, calling `POST /api/auth/logout` and clearing encrypted token & user profile locally even if offline.
   - Wired `securityNotice` banner and disabled sign-in controls on `LoginScreen` when Keystore encryption is unavailable.

3. **Network & Log Hygiene (`BlueCarbonApp.kt`):**
   - Configures `HttpLoggingInterceptor` with `Level.BASIC` in debug builds and `Level.NONE` in release builds, explicitly redacting `Authorization`, `Cookie`, and `Set-Cookie` headers.

---

## 2. Verification Results

- **JVM Unit Tests (`AuthRepositoryTest`):** `5/5` passing across both `testDebugUnitTest` and `testReleaseUnitTest`:
  - Keystore token persistence and retrieval
  - `refreshSession()` validation and `401` local revocation
  - Keystore-unavailable fail-closed behavior (zero plaintext fallback)
  - `KeyPermanentlyInvalidatedException` write failure & `AEADBadTagException` read corruption recovery (clears corrupted store safely)
  - `logoutAndRevoke()` backend revocation + local credential clearing
- **Emulator Instrumented Keystore Tests (`AuthKeystoreInstrumentedTest`):** `2/2` passing on `Medium_Phone_API_36.1(AVD) - 16`:
  - `realAndroidKeystore_encryptsTokenOnDisk_purgesLegacyFallback_andClearsOnLogout`: Verifies real Android Keystore `EncryptedSharedPreferences` stores ciphertext on disk (raw XML files contain no plaintext token), removes legacy `mrv_fallback_auth_prefs`, and removes entries on logout.
  - `corruptedCiphertext_orKeystoreUnavailable_failsClosedWithoutPlaintextFallback`: Verifies simulated `AEADBadTagException` and unavailable Keystore fail closed without storing or returning plaintext credentials.
- **Live Emulator Launch Logcat Audit:** Inspected `adb logcat` after cold-starting `org.bluecarbon.mrv.debug/org.bluecarbon.mrv.ui.MainActivity`; confirmed zero leaked tokens, cookies, or passwords.

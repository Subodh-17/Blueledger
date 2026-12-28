package org.bluecarbon.mrv.data.api

import java.net.URI
import java.util.Locale

/**
 * Runtime endpoint validation mirrored from `android/app/build.gradle` (`validateEndpointUrl`).
 * Kept in both places because Gradle executes in Groovy during configuration, before Kotlin sources compile;
 * parity across edge cases is verified in `ServerConfigUnitTest`.
 */
object ServerConfig {
    const val DOCUMENTED_RELEASE_BASE_URL = "https://blueledger-backend-ihtb.onrender.com/"
    const val DEFAULT_DEBUG_BASE_URL = "http://10.0.2.2:3001/"

    fun validateBaseUrl(rawUrl: String?, isDebug: Boolean): String {
        val trimmed = rawUrl?.trim().orEmpty()
        require(trimmed.isNotEmpty()) {
            if (isDebug) "Debug BASE_URL must not be blank."
            else "Release BASE_URL is missing. Configure BLUELEDGER_RELEASE_BASE_URL with an HTTPS endpoint."
        }

        val uri = try {
            URI(trimmed)
        } catch (e: Exception) {
            throw IllegalArgumentException("Invalid server BASE_URL: $trimmed", e)
        }

        require(uri.rawUserInfo == null) {
            "Server BASE_URL must not embed credentials: $trimmed"
        }

        val scheme = uri.scheme?.lowercase(Locale.US)
        val host = uri.host?.lowercase(Locale.US)
        require(!host.isNullOrBlank()) {
            "Server BASE_URL must include a valid hostname: $trimmed"
        }

        if (isDebug) {
            require(scheme == "http" || scheme == "https") {
                "Debug BASE_URL must use http or https: $trimmed"
            }
        } else {
            require(scheme == "https") {
                "Release builds must use HTTPS (got '${scheme ?: "none"}' in $trimmed)."
            }
            require(!isDevOrLoopbackHost(host)) {
                "Release builds must not target localhost, emulator, or private dev hosts (got '$host')."
            }
        }

        return if (trimmed.endsWith("/")) trimmed else "$trimmed/"
    }

    internal fun isDevOrLoopbackHost(rawHost: String): Boolean {
        val host = rawHost.trim().trimStart('[').trimEnd(']').trimEnd('.').lowercase(Locale.US)
        if (host == "localhost" ||
            host == "127.0.0.1" ||
            host == "::1" ||
            host == "0:0:0:0:0:0:0:1" ||
            host == "0.0.0.0" ||
            host == "10.0.2.2" ||
            host == "10.0.3.2" ||
            host.endsWith(".local") ||
            host.endsWith(".localhost")
        ) {
            return true
        }
        val octets = host.split(".")
        if (octets.size == 4) {
            val nums = octets.map { s ->
                if (s.isEmpty() || !s.all { it in '0'..'9' }) return false
                val n = s.toIntOrNull() ?: return false
                if (n !in 0..255) return false
                n
            }
            val a = nums[0]
            val b = nums[1]
            if (a == 10 || a == 127) return true
            if (a == 192 && b == 168) return true
            if (a == 172 && b in 16..31) return true
        }
        return false
    }
}

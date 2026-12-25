package org.bluecarbon.mrv

import com.google.common.truth.Truth.assertThat
import org.bluecarbon.mrv.data.api.ServerConfig
import org.junit.Assert.assertThrows
import org.junit.Test

class ServerConfigUnitTest {

    @Test
    fun debugConfiguration_allowsEmulatorLoopbackAndAddsTrailingSlash() {
        assertThat(ServerConfig.validateBaseUrl("http://10.0.2.2:4000", isDebug = true))
            .isEqualTo("http://10.0.2.2:4000/")
        assertThat(ServerConfig.validateBaseUrl("http://127.0.0.1:4000/", isDebug = true))
            .isEqualTo("http://127.0.0.1:4000/")
        assertThat(ServerConfig.validateBaseUrl(ServerConfig.DEFAULT_DEBUG_BASE_URL, isDebug = true))
            .isEqualTo("http://10.0.2.2:4000/")
    }

    @Test
    fun releaseConfiguration_acceptsDocumentedHttpsBackend() {
        assertThat(ServerConfig.validateBaseUrl(ServerConfig.DOCUMENTED_RELEASE_BASE_URL, isDebug = false))
            .isEqualTo("https://blueledger-backend-k4rg.onrender.com/")
        assertThat(ServerConfig.validateBaseUrl("https://api.blueledger.org", isDebug = false))
            .isEqualTo("https://api.blueledger.org/")
    }

    @Test
    fun missingOrInvalidUrls_failClearly() {
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("   ", isDebug = true)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("not a url", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("ftp://blueledger-backend-k4rg.onrender.com/", isDebug = true)
        }
    }

    @Test
    fun releaseConfiguration_rejectsCleartextHttpAndDevLoopbackHosts() {
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("http://blueledger-backend-k4rg.onrender.com/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("http://10.0.2.2:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://localhost:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://127.0.0.1:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://192.168.1.25:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://10.0.2.2:4000/", isDebug = false)
        }
    }

    @Test
    fun compiledBuildConfig_matchesCurrentBuildTypeRules() {
        // In debug unit tests BuildConfig.DEBUG == true; in release unit tests BuildConfig.DEBUG == false (must be HTTPS).
        val validated = ServerConfig.validateBaseUrl(BuildConfig.BASE_URL, BuildConfig.DEBUG)
        assertThat(validated).isEqualTo(BuildConfig.BASE_URL)
        if (!BuildConfig.DEBUG) {
            assertThat(BuildConfig.BASE_URL).startsWith("https://")
            assertThat(BuildConfig.BASE_URL).doesNotContain("10.0.2.2")
            assertThat(BuildConfig.BASE_URL).doesNotContain("localhost")
        }
    }
}

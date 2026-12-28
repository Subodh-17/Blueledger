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
            .isEqualTo("http://10.0.2.2:3001/")
    }

    @Test
    fun releaseConfiguration_acceptsDocumentedHttpsBackend() {
        assertThat(ServerConfig.validateBaseUrl(ServerConfig.DOCUMENTED_RELEASE_BASE_URL, isDebug = false))
            .isEqualTo("https://blueledger-backend-ihtb.onrender.com/")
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
            ServerConfig.validateBaseUrl("ftp://blueledger-backend-ihtb.onrender.com/", isDebug = true)
        }
    }

    @Test
    fun releaseConfiguration_rejectsCleartextHttpAndDevLoopbackHosts() {
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("http://blueledger-backend-ihtb.onrender.com/", isDebug = false)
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
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://10.0.3.2:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://0.0.0.0:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://127.0.0.2:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://[::1]:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://[0:0:0:0:0:0:0:1]:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://localhost.:4000/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://dev.local/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://api.localhost/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://172.16.0.1/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://172.31.255.254/", isDebug = false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            ServerConfig.validateBaseUrl("https://10.255.255.255/", isDebug = false)
        }
    }

    @Test
    fun credentialsAndMalformedHosts_rejectedInDebugAndRelease() {
        val rejected = listOf(
            null,
            "https://user:pass@api.blueledger.org/",
            "http://user@10.0.2.2:3001/",
            "https://@api.blueledger.org/",
            "https:///path-only",
            "https://bad host.example.com/",
            "wss://api.blueledger.org/",
            "javascript:alert(1)"
        )
        for (url in rejected) {
            assertThrows(IllegalArgumentException::class.java) {
                ServerConfig.validateBaseUrl(url, isDebug = true)
            }
            assertThrows(IllegalArgumentException::class.java) {
                ServerConfig.validateBaseUrl(url, isDebug = false)
            }
        }
    }

    @Test
    fun boundaryPublicAddresses_acceptedInRelease() {
        // Adjacent to RFC1918 172.16.0.0/12 and non-numeric hostnames starting with 172.16.
        assertThat(ServerConfig.validateBaseUrl("https://172.15.0.1", isDebug = false))
            .isEqualTo("https://172.15.0.1/")
        assertThat(ServerConfig.validateBaseUrl("https://172.32.0.1/", isDebug = false))
            .isEqualTo("https://172.32.0.1/")
        assertThat(ServerConfig.validateBaseUrl("https://172.16.api.blueledger.org/", isDebug = false))
            .isEqualTo("https://172.16.api.blueledger.org/")
        // Uppercase scheme/host and whitespace trimming match build.gradle behavior.
        assertThat(ServerConfig.validateBaseUrl("  HTTPS://API.BlueLedger.org  ", isDebug = false))
            .isEqualTo("HTTPS://API.BlueLedger.org/")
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

package org.bluecarbon.mrv.data.api

import com.google.gson.Gson
import okhttp3.OkHttpClient
import org.bluecarbon.mrv.data.repository.AuthRepository
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

/**
 * Builds an [MrvApiService] pinned to one session (user id + session epoch). The token provider returns a
 * token only while that exact session is active, and [AuthInterceptor] aborts with [SessionChangedException]
 * before and after reading the token once the session has ended or switched user. This is the single
 * implementation used by [org.bluecarbon.mrv.BlueCarbonApp] and by the instrumented tests.
 */
object SessionPinnedApiFactory {
    fun create(
        baseUrl: String,
        baseClient: OkHttpClient,
        gson: Gson,
        authRepository: AuthRepository,
        expectedUserId: String,
        expectedEpoch: Long
    ): MrvApiService {
        val pinnedClient = baseClient.newBuilder()
            .addInterceptor(
                AuthInterceptor(
                    tokenProvider = {
                        val session = authRepository.getActiveSession()
                        if (session != null && session.user.id == expectedUserId && session.epoch == expectedEpoch) {
                            session.token
                        } else {
                            null
                        }
                    },
                    sessionCheck = { authRepository.isSessionValid(expectedUserId, expectedEpoch) }
                )
            )
            .build()

        return Retrofit.Builder()
            .baseUrl(baseUrl)
            .client(pinnedClient)
            .addConverterFactory(GsonConverterFactory.create(gson))
            .build()
            .create(MrvApiService::class.java)
    }
}

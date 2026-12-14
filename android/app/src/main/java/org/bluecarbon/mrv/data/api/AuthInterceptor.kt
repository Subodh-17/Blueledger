package org.bluecarbon.mrv.data.api

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

class SessionChangedException(message: String) : IOException(message)

/**
 * Adds platform headers and the Bearer token from [tokenProvider].
 * When [sessionCheck] is supplied (e.g. a pinned session epoch during background sync), any request
 * dispatched after logout or user switch aborts with [SessionChangedException] before hitting the wire.
 */
class AuthInterceptor(
    private val tokenProvider: () -> String?,
    private val sessionCheck: (() -> Boolean)? = null
) : Interceptor {

    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        if (sessionCheck != null && !sessionCheck.invoke()) {
            throw SessionChangedException("Authenticated session ended or switched user before request dispatch.")
        }
        val builder = original.newBuilder()
            .header("X-Client-Platform", "Android-Native")
            .header("Accept", "application/json")

        val token = tokenProvider()
        if (sessionCheck != null && !sessionCheck.invoke()) {
            throw SessionChangedException("Authenticated session changed while reading session credentials.")
        }
        if (!token.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $token")
        }

        return chain.proceed(builder.build())
    }
}

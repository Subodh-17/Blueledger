package org.bluecarbon.mrv

import android.app.Application
import com.google.gson.Gson
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import org.bluecarbon.mrv.data.api.AuthInterceptor
import org.bluecarbon.mrv.data.api.MrvApiService
import org.bluecarbon.mrv.data.api.ServerConfig
import org.bluecarbon.mrv.data.api.SessionPinnedApiFactory
import org.bluecarbon.mrv.data.db.AppDatabase
import org.bluecarbon.mrv.data.repository.*
import org.bluecarbon.mrv.sync.SyncManager
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.util.concurrent.TimeUnit

class BlueCarbonApp : Application() {

    lateinit var database: AppDatabase
        private set

    lateinit var apiService: MrvApiService
        private set

    lateinit var authRepository: AuthRepository
        private set

    lateinit var projectRepository: ProjectRepository
        private set

    lateinit var recordRepository: RecordRepository
        private set

    lateinit var evidenceRepository: EvidenceRepository
        private set

    private lateinit var baseOkHttpClient: OkHttpClient
    private lateinit var validatedBaseUrl: String
    private val gson = Gson()

    override fun onCreate() {
        super.onCreate()

        database = AppDatabase.getDatabase(this)
        validatedBaseUrl = ServerConfig.validateBaseUrl(BuildConfig.BASE_URL, BuildConfig.DEBUG)

        var currentTokenProvider: (() -> String?) = { null }

        val logging = HttpLoggingInterceptor().apply {
            redactHeader("Authorization")
            redactHeader("Cookie")
            redactHeader("Set-Cookie")
            level = if (BuildConfig.DEBUG) HttpLoggingInterceptor.Level.BASIC else HttpLoggingInterceptor.Level.NONE
        }

        baseOkHttpClient = OkHttpClient.Builder()
            .addInterceptor(logging)
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()

        val uiOkHttpClient = baseOkHttpClient.newBuilder()
            .addInterceptor(AuthInterceptor(tokenProvider = { currentTokenProvider() }))
            .build()

        val retrofit = Retrofit.Builder()
            .baseUrl(validatedBaseUrl)
            .client(uiOkHttpClient)
            .addConverterFactory(GsonConverterFactory.create(gson))
            .build()

        apiService = retrofit.create(MrvApiService::class.java)

        authRepository = AuthRepository(
            context = this,
            apiService = apiService,
            onSessionInvalidated = { SyncManager.cancelAllSync(this) }
        )
        currentTokenProvider = { authRepository.getToken() }

        projectRepository = ProjectRepository(
            projectDao = database.projectDao(),
            apiService = apiService,
            gson = gson,
            currentUserIdProvider = { authRepository.currentUserIdOrNull() }
        )
        recordRepository = RecordRepository(
            recordDao = database.recordDao(),
            gson = gson,
            currentUserIdProvider = { authRepository.currentUserIdOrNull() }
        )
        evidenceRepository = EvidenceRepository(
            evidenceDao = database.evidenceDao(),
            recordDao = database.recordDao(),
            currentUserIdProvider = { authRepository.currentUserIdOrNull() }
        )

        if (authRepository.isLoggedIn) {
            SyncManager.schedulePeriodicSync(this)
        }
    }

    /**
     * Builds an [MrvApiService] pinned strictly to [expectedUserId] and [expectedEpoch].
     * Any HTTP call executed after logout or account switch aborts with [SessionChangedException]
     * before dispatching over the network.
     */
    fun createSessionPinnedApiService(expectedUserId: String, expectedEpoch: Long): MrvApiService =
        SessionPinnedApiFactory.create(
            baseUrl = validatedBaseUrl,
            baseClient = baseOkHttpClient,
            gson = gson,
            authRepository = authRepository,
            expectedUserId = expectedUserId,
            expectedEpoch = expectedEpoch
        )
}

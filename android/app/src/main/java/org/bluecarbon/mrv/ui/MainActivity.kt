package org.bluecarbon.mrv.ui

import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.BlueCarbonApp
import org.bluecarbon.mrv.sync.SyncManager
import org.bluecarbon.mrv.ui.screens.*
import org.bluecarbon.mrv.ui.theme.BlueCarbonMRVTheme

class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val app = application as BlueCarbonApp

        setContent {
            BlueCarbonMRVTheme {
                val navController = rememberNavController()
                val scope = rememberCoroutineScope()
                val authRepo = app.authRepository
                val projectRepo = app.projectRepository
                val recordRepo = app.recordRepository
                val evidenceRepo = app.evidenceRepository

                val currentUser by authRepo.currentUser.collectAsState()
                val legacyRecovery by recordRepo.legacyRecoveryCounts()
                    .collectAsState(initial = LegacyRecoveryCounts.NONE)
                val startDestination = if (authRepo.isLoggedIn) "projects" else "login"

                LaunchedEffect(Unit) {
                    if (authRepo.isLoggedIn) authRepo.refreshSession()
                }

                // Whenever the session ends (logout, startup rejection, or a 401 during background sync),
                // wipe the navigation backstack back to sign-in. Owner-scoped data stays quarantined on disk.
                LaunchedEffect(currentUser) {
                    val route = navController.currentBackStackEntry?.destination?.route
                    if (currentUser == null && route != null && route != "login") {
                        navController.navigate("login") {
                            popUpTo(0) { inclusive = true }
                            launchSingleTop = true
                        }
                    }
                }

                NavHost(navController = navController, startDestination = startDestination) {
                    composable("login") {
                        LoginScreen(
                            authRepo = authRepo,
                            onLoginSuccess = {
                                SyncManager.schedulePeriodicSync(app)
                                SyncManager.triggerImmediateSync(app)
                                navController.navigate("projects") {
                                    popUpTo("login") { inclusive = true }
                                }
                            }
                        )
                    }

                    composable("projects") {
                        val user = currentUser
                        if (user != null) {
                            ProjectListScreen(
                                ownerUserId = user.id,
                                legacyRecovery = legacyRecovery,
                                currentUserName = user.name,
                                currentUserEmail = user.email,
                                projectRepo = projectRepo,
                                onProjectSelected = { pId, pCode ->
                                    navController.navigate("record_create/$pId/$pCode")
                                },
                                onViewSyncQueue = {
                                    navController.navigate("sync_queue")
                                },
                                onLogout = {
                                    scope.launch {
                                        SyncManager.cancelAllSync(app)
                                        authRepo.logoutAndRevoke()
                                        navController.navigate("login") {
                                            popUpTo(0) { inclusive = true }
                                        }
                                    }
                                }
                            )
                        }
                    }

                    composable(
                        route = "record_create/{projectId}/{projectCode}",
                        arguments = listOf(
                            navArgument("projectId") { type = NavType.StringType },
                            navArgument("projectCode") { type = NavType.StringType }
                        )
                    ) { backStackEntry ->
                        val user = currentUser
                        if (user != null) {
                            val pId = backStackEntry.arguments?.getString("projectId") ?: ""
                            val pCode = backStackEntry.arguments?.getString("projectCode") ?: ""

                            RecordCreateScreen(
                                ownerUserId = user.id,
                                projectId = pId,
                                projectCode = pCode,
                                recordRepo = recordRepo,
                                onNavigateBack = { navController.popBackStack() },
                                onAttachEvidence = { localRecordId ->
                                    navController.navigate("evidence_capture/$localRecordId")
                                }
                            )
                        }
                    }

                    composable(
                        route = "evidence_capture/{localRecordId}",
                        arguments = listOf(
                            navArgument("localRecordId") { type = NavType.StringType }
                        )
                    ) { backStackEntry ->
                        val user = currentUser
                        if (user != null) {
                            val rId = backStackEntry.arguments?.getString("localRecordId") ?: ""

                            EvidenceCaptureScreen(
                                localRecordId = rId,
                                ownerUserId = user.id,
                                recordRepo = recordRepo,
                                evidenceRepo = evidenceRepo,
                                onNavigateBack = { navController.popBackStack() },
                                onQueueForSync = {
                                    navController.navigate("sync_queue") {
                                        popUpTo("projects") { inclusive = false }
                                    }
                                }
                            )
                        }
                    }

                    composable("sync_queue") {
                        val user = currentUser
                        if (user != null) {
                            SyncStatusScreen(
                                ownerUserId = user.id,
                                recordRepo = recordRepo,
                                onNavigateBack = { navController.popBackStack() }
                            )
                        }
                    }
                }
            }
        }
    }
}

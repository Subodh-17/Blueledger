package org.bluecarbon.mrv.ui.screens

import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.filled.CloudSync
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.data.db.LocalProject
import org.bluecarbon.mrv.data.repository.ProjectRepository

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectListScreen(
    ownerUserId: String,
    currentUserName: String? = null,
    currentUserEmail: String? = null,
    projectRepo: ProjectRepository,
    onProjectSelected: (String, String) -> Unit,
    onViewSyncQueue: () -> Unit,
    onLogout: () -> Unit = {},
    legacyRecovery: LegacyRecoveryCounts = LegacyRecoveryCounts.NONE
) {
    val projects by projectRepo.projectsForUser(ownerUserId).collectAsState(initial = emptyList())
    val scope = rememberCoroutineScope()
    var isRefreshing by remember { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Assigned Projects") },
                actions = {
                    IconButton(onClick = onViewSyncQueue) {
                        Icon(Icons.Default.CloudSync, contentDescription = "Sync Queue")
                    }
                    IconButton(onClick = {
                        isRefreshing = true
                        scope.launch {
                            projectRepo.refreshProjects(ownerUserId)
                            isRefreshing = false
                        }
                    }) {
                        Icon(Icons.Default.Refresh, contentDescription = "Refresh")
                    }
                    IconButton(onClick = onLogout) {
                        Icon(Icons.AutoMirrored.Filled.ExitToApp, contentDescription = "Sign Out")
                    }
                }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
        ) {
            if (!currentUserName.isNullOrBlank() || !currentUserEmail.isNullOrBlank()) {
                Surface(
                    color = MaterialTheme.colorScheme.secondaryContainer,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = "Signed in: ${listOfNotNull(currentUserName, currentUserEmail).joinToString(" • ")}",
                        fontSize = 12.sp,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                    )
                }
            }

            LegacyRecoveryNotice(
                counts = legacyRecovery,
                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 12.dp),
                onOpenDetails = onViewSyncQueue
            )

            Box(modifier = Modifier.fillMaxSize()) {
                if (projects.isEmpty()) {
                    Column(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Text("No local projects cached for this account.")
                        Spacer(modifier = Modifier.height(12.dp))
                        Button(onClick = {
                            isRefreshing = true
                            scope.launch {
                                projectRepo.refreshProjects(ownerUserId)
                                isRefreshing = false
                            }
                        }) {
                            Text("Fetch Projects from Server")
                        }
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        items(projects) { project ->
                            ProjectCard(project = project, onSelect = {
                                onProjectSelected(project.id, project.code)
                            })
                        }
                    }
                }

                if (isRefreshing) {
                    CircularProgressIndicator(
                        modifier = Modifier.align(Alignment.Center)
                    )
                }
            }
        }
    }
}

@Composable
fun ProjectCard(
    project: LocalProject,
    onSelect: () -> Unit
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onSelect() },
        elevation = CardDefaults.cardElevation(defaultElevation = 2.dp)
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = project.code,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.primary,
                    fontSize = 14.sp
                )
                AssistChip(
                    onClick = onSelect,
                    label = { Text(project.ecosystemType, fontSize = 11.sp) }
                )
            }
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = project.name,
                fontWeight = FontWeight.SemiBold,
                fontSize = 17.sp
            )
            if (project.climateRegion != null) {
                Text(
                    text = "Climate: ${project.climateRegion} | Status: ${project.status}",
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f),
                    modifier = Modifier.padding(top = 4.dp)
                )
            }
        }
    }
}

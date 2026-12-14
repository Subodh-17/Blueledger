package org.bluecarbon.mrv.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.sync.SyncManager

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SyncStatusScreen(
    ownerUserId: String,
    recordRepo: RecordRepository,
    onNavigateBack: () -> Unit
) {
    val context = LocalContext.current
    val records by recordRepo.recordsForUser(ownerUserId).collectAsState(initial = emptyList())
    val otherProtectedCount by recordRepo.otherUsersProtectedCount(ownerUserId).collectAsState(initial = 0)
    val legacyRecovery by recordRepo.legacyRecoveryCounts().collectAsState(initial = LegacyRecoveryCounts.NONE)
    val scope = rememberCoroutineScope()

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Offline Sync Queue") },
                navigationIcon = {
                    IconButton(onClick = onNavigateBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Button(
                onClick = {
                    SyncManager.triggerImmediateSync(context)
                },
                modifier = Modifier.fillMaxWidth()
            ) {
                Icon(Icons.Default.Sync, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Sync Now (Connect to Registry)")
            }

            LegacyRecoveryNotice(counts = legacyRecovery)

            if (otherProtectedCount > 0) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
                ) {
                    Text(
                        text = "$otherProtectedCount offline record(s) belonging to another signed-in user remain protected on this device and will sync only when that user signs in.",
                        fontSize = 12.sp,
                        modifier = Modifier.padding(12.dp)
                    )
                }
            }

            val failedCount = records.count { it.syncStatus == "SYNC_FAILED" }
            if (failedCount > 0) {
                OutlinedButton(
                    onClick = {
                        scope.launch {
                            recordRepo.requeueFailed(ownerUserId)
                            SyncManager.triggerImmediateSync(context)
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Icon(Icons.Default.Refresh, contentDescription = null)
                    Spacer(modifier = Modifier.width(8.dp))
                    Text("Retry $failedCount failed record(s)")
                }
            }

            Text("My Local Monitoring Records (${records.size})", fontWeight = FontWeight.Bold, fontSize = 16.sp)

            if (records.isEmpty()) {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("No records in local storage for this user.")
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    items(records) { r ->
                        Card(modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.padding(14.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = "${r.projectCode} — ${r.activityDate}",
                                        fontWeight = FontWeight.Bold,
                                        fontSize = 15.sp
                                    )
                                    AssistChip(
                                        onClick = {},
                                        label = { Text(r.syncStatus) }
                                    )
                                }
                                Text(
                                    text = "Area: ${r.areaHa} ha | Ecosystem: ${r.ecosystemType}",
                                    fontSize = 13.sp,
                                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f)
                                )
                                if (!r.remoteId.isNullOrBlank()) {
                                    Text(
                                        text = "Remote ID: ${r.remoteId.take(12)}...",
                                        fontSize = 12.sp,
                                        color = MaterialTheme.colorScheme.primary
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

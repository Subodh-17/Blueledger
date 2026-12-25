package org.bluecarbon.mrv.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.RecordRepository

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EvidenceCaptureScreen(
    localRecordId: String,
    recordRepo: RecordRepository,
    evidenceRepo: EvidenceRepository,
    onNavigateBack: () -> Unit,
    onQueueForSync: () -> Unit
) {
    val scope = rememberCoroutineScope()
    val evidenceList by evidenceRepo.getEvidenceForRecord(localRecordId).collectAsState(initial = emptyList())

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Evidence Capture") },
                navigationIcon = {
                    IconButton(onClick = onNavigateBack) {
                        Icon(Icons.Default.ArrowBack, contentDescription = "Back")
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
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Text("Plot Evidence Items (${evidenceList.size})", fontWeight = FontWeight.Bold)
                    Spacer(modifier = Modifier.height(8.dp))

                    if (evidenceList.isEmpty()) {
                        Text(
                            text = "No evidence attached yet. A survey needs at least one photo before it can be submitted.",
                            fontSize = 13.sp,
                            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f)
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.heightIn(max = 240.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            items(evidenceList) { ev ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(ev.fileName, fontWeight = FontWeight.Medium, fontSize = 14.sp)
                                        Text("SHA: ${ev.sha256.take(12)}...", fontSize = 12.sp, color = MaterialTheme.colorScheme.primary)
                                        Text("GPS: ${ev.latitude}, ${ev.longitude} (±${ev.accuracyMeters}m)", fontSize = 11.sp)
                                    }
                                    AssistChip(
                                        onClick = {},
                                        label = { Text(ev.syncStatus) }
                                    )
                                }
                                HorizontalDivider()
                            }
                        }
                    }
                }
            }

            Button(onClick = {}, enabled = false, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.Default.PhotoCamera, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Take photo (not available)")
            }
            Text(
                text = "This version of the app can't take photos. Your survey is saved on this phone. To submit it, enter it on the BlueLedger website and attach your photos there.",
                fontSize = 13.sp
            )

            Spacer(modifier = Modifier.weight(1f))

            Button(
                onClick = {
                    scope.launch {
                        recordRepo.queueForSync(localRecordId)
                        onQueueForSync()
                    }
                },
                modifier = Modifier.fillMaxWidth(),
                enabled = evidenceList.isNotEmpty()
            ) {
                Icon(Icons.Default.CloudUpload, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Queue Record for Server Sync")
            }
        }
    }
}

package org.bluecarbon.mrv.ui.screens

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.data.repository.RecordRepository
import java.text.SimpleDateFormat
import java.util.*

private val ALLOWED_ACTIVITIES = listOf(
    "MONITORING_SURVEY",
    "PLANTING",
    "TRANSPLANTING",
    "MAINTENANCE",
    "HYDROLOGY_RESTORATION"
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecordCreateScreen(
    projectId: String,
    projectCode: String,
    recordRepo: RecordRepository,
    onNavigateBack: () -> Unit,
    onAttachEvidence: (String) -> Unit
) {
    val today = remember {
        SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
    }

    var activityType by remember { mutableStateOf("MONITORING_SURVEY") }
    var activityDate by remember { mutableStateOf(today) }
    var areaHaText by remember { mutableStateOf("") }
    var ecosystemType by remember { mutableStateOf("MANGROVE") }
    var latitudeText by remember { mutableStateOf("") }
    var longitudeText by remember { mutableStateOf("") }
    var canopyCoverText by remember { mutableStateOf("") }
    var seedlingsText by remember { mutableStateOf("") }
    var observations by remember { mutableStateOf("") }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("New Plot Survey ($projectCode)") },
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
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Text("Activity Type", style = MaterialTheme.typography.labelLarge)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                ALLOWED_ACTIVITIES.forEach { act ->
                    FilterChip(
                        selected = activityType == act,
                        onClick = { activityType = act },
                        label = { Text(act.replace("_", " ")) }
                    )
                }
            }

            OutlinedTextField(
                value = activityDate,
                onValueChange = { activityDate = it },
                label = { Text("Activity Date (YYYY-MM-DD)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = areaHaText,
                onValueChange = { areaHaText = it },
                label = { Text("Area (Hectares, >= 0.01)") },
                modifier = Modifier.fillMaxWidth()
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                OutlinedTextField(
                    value = latitudeText,
                    onValueChange = { latitudeText = it },
                    label = { Text("Latitude (optional)") },
                    modifier = Modifier.weight(1f)
                )
                OutlinedTextField(
                    value = longitudeText,
                    onValueChange = { longitudeText = it },
                    label = { Text("Longitude (optional)") },
                    modifier = Modifier.weight(1f)
                )
            }

            OutlinedTextField(
                value = ecosystemType,
                onValueChange = { ecosystemType = it },
                label = { Text("Ecosystem (MANGROVE, SEAGRASS, SALT_MARSH)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = canopyCoverText,
                onValueChange = { canopyCoverText = it },
                label = { Text("Canopy Cover % (e.g. 45.0)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = seedlingsText,
                onValueChange = { seedlingsText = it },
                label = { Text("Seedlings planted (optional)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = observations,
                onValueChange = { observations = it },
                label = { Text("Field Observations") },
                modifier = Modifier.fillMaxWidth(),
                minLines = 3
            )

            if (errorMessage != null) {
                Text(
                    text = errorMessage!!,
                    color = MaterialTheme.colorScheme.error
                )
            }

            Button(
                onClick = {
                    val area = areaHaText.toDoubleOrNull()
                    val canopy = canopyCoverText.toDoubleOrNull()
                    val seedlings = seedlingsText.trim().toIntOrNull()
                    val lat = latitudeText.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull()
                    val lon = longitudeText.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull()

                    if (area == null || area < 0.01) {
                        errorMessage = "Area must be at least 0.01 hectares"
                        return@Button
                    }
                    if (canopy == null || canopy !in 0.0..100.0) {
                        errorMessage = "Canopy cover must be between 0% and 100%"
                        return@Button
                    }
                    if (seedlingsText.isNotBlank() && (seedlings == null || seedlings < 0)) {
                        errorMessage = "Seedlings planted must be a whole number, or left empty"
                        return@Button
                    }
                    if (latitudeText.isNotBlank() && (lat == null || lat !in -90.0..90.0)) {
                        errorMessage = "Latitude must be between -90 and 90"
                        return@Button
                    }
                    if (longitudeText.isNotBlank() && (lon == null || lon !in -180.0..180.0)) {
                        errorMessage = "Longitude must be between -180 and 180"
                        return@Button
                    }

                    errorMessage = null
                    scope.launch {
                        val measurements = mutableMapOf<String, Any>(
                            "canopy_cover_pct" to canopy
                        )
                        if (seedlings != null) {
                            measurements["seedlings_planted"] = seedlings
                        }

                        val draft = recordRepo.createDraft(
                            projectId = projectId,
                            projectCode = projectCode,
                            activityType = activityType,
                            activityDate = activityDate.trim(),
                            latitude = lat,
                            longitude = lon,
                            areaHa = area,
                            ecosystemType = ecosystemType.trim().uppercase(),
                            methodologyVersion = "IPCC-WS2013-T1-v1",
                            measurements = measurements,
                            observations = observations.trim().ifBlank { null }
                        )

                        onAttachEvidence(draft.localId)
                    }
                },
                modifier = Modifier.fillMaxWidth()
            ) {
                Icon(Icons.Default.CameraAlt, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Save Draft")
            }
        }
    }
}

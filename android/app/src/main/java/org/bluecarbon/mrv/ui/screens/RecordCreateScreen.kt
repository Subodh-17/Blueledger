package org.bluecarbon.mrv.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.bluecarbon.mrv.data.repository.RecordRepository
import java.text.SimpleDateFormat
import java.util.*

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecordCreateScreen(
    ownerUserId: String,
    projectId: String,
    projectCode: String,
    recordRepo: RecordRepository,
    onNavigateBack: () -> Unit,
    onAttachEvidence: (String) -> Unit
) {
    val today = remember {
        SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
    }

    val activityTypes = remember {
        listOf("MONITORING_SURVEY", "PLANTING", "TRANSPLANTING", "MAINTENANCE", "HYDROLOGY_RESTORATION")
    }
    var activityType by remember { mutableStateOf("MONITORING_SURVEY") }
    var activityMenuExpanded by remember { mutableStateOf(false) }
    var activityDate by remember { mutableStateOf(today) }
    var areaHaText by remember { mutableStateOf("") }
    var ecosystemType by remember { mutableStateOf("MANGROVE") }
    var canopyCoverText by remember { mutableStateOf("") }
    var salinityText by remember { mutableStateOf("") }
    var seedlingsText by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    val allowedEcosystems = remember { setOf("MANGROVE", "SEAGRASS", "SALT_MARSH") }
    var isSubmitting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("New Plot Survey ($projectCode)") },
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
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            ExposedDropdownMenuBox(
                expanded = activityMenuExpanded,
                onExpandedChange = { activityMenuExpanded = !activityMenuExpanded }
            ) {
                OutlinedTextField(
                    value = activityType,
                    onValueChange = {},
                    readOnly = true,
                    label = { Text("Activity Type") },
                    trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = activityMenuExpanded) },
                    modifier = Modifier.menuAnchor().fillMaxWidth()
                )
                ExposedDropdownMenu(
                    expanded = activityMenuExpanded,
                    onDismissRequest = { activityMenuExpanded = false }
                ) {
                    activityTypes.forEach { type ->
                        DropdownMenuItem(
                            text = { Text(type) },
                            onClick = {
                                activityType = type
                                activityMenuExpanded = false
                            }
                        )
                    }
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
                label = { Text("Area (Hectares)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = ecosystemType,
                onValueChange = { ecosystemType = it },
                label = { Text("Ecosystem (MANGROVE, SEAGRASS, SALT_MARSH)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = canopyCoverText,
                onValueChange = { canopyCoverText = it },
                label = { Text("Canopy Cover %") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = salinityText,
                onValueChange = { salinityText = it },
                label = { Text("Water salinity in ppt (needed for credits)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = seedlingsText,
                onValueChange = { seedlingsText = it },
                label = { Text("Seedlings planted (optional)") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = notes,
                onValueChange = { notes = it },
                label = { Text("Field Notes & Plot Observations") },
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
                enabled = !isSubmitting,
                onClick = {
                    if (isSubmitting) return@Button
                    val dateStr = activityDate.trim()
                    val dateValid = Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(dateStr) && run {
                        val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { isLenient = false }
                        try { sdf.parse(dateStr) != null } catch (_: Exception) { false }
                    }
                    if (!dateValid) {
                        errorMessage = "Activity date must be a valid date in YYYY-MM-DD format"
                        return@Button
                    }
                    val eco = ecosystemType.trim().uppercase(Locale.US)
                    if (eco !in allowedEcosystems) {
                        errorMessage = "Ecosystem must be one of MANGROVE, SEAGRASS, or SALT_MARSH"
                        return@Button
                    }
                    val area = areaHaText.toDoubleOrNull()
                    val canopy = canopyCoverText.toDoubleOrNull()
                    val seedlings = seedlingsText.trim().toIntOrNull()

                    if (area == null || !area.isFinite() || area < 0.01) {
                        errorMessage = "Area must be at least 0.01 hectares"
                        return@Button
                    }
                    if (canopy == null || canopy !in 0.0..100.0) {
                        errorMessage = "Canopy cover must be between 0% and 100%"
                        return@Button
                    }
                    val salinity = salinityText.trim().toDoubleOrNull()
                    if (salinityText.isNotBlank() && (salinity == null || salinity !in 0.0..60.0)) {
                        errorMessage = "Water salinity must be between 0 and 60 ppt, or left empty"
                        return@Button
                    }
                    if (seedlingsText.isNotBlank() && (seedlings == null || seedlings < 0)) {
                        errorMessage = "Seedlings planted must be a whole number, or left empty"
                        return@Button
                    }

                    errorMessage = null
                    isSubmitting = true
                    scope.launch {
                        try {
                            val measurements = mutableMapOf<String, Any>(
                                "canopy_cover_pct" to canopy
                            )
                            if (salinity != null) measurements["water_salinity_ppt"] = salinity
                            if (seedlings != null) measurements["seedlings_planted"] = seedlings

                            val draft = recordRepo.createDraft(
                                projectId = projectId,
                                projectCode = projectCode,
                                activityType = activityType,
                                activityDate = dateStr,
                                areaHa = area,
                                ecosystemType = eco,
                                methodologyVersion = "IPCC-WS2013-T1-v1",
                                measurements = measurements,
                                notes = notes.trim().ifBlank { null },
                                ownerUserId = ownerUserId
                            )

                            onAttachEvidence(draft.localId)
                        } catch (e: Exception) {
                            errorMessage = e.message ?: "Unable to create record"
                        } finally {
                            isSubmitting = false
                        }
                    }
                },
                modifier = Modifier.fillMaxWidth()
            ) {
                Icon(Icons.Default.CameraAlt, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Save Draft & Attach Evidence")
            }
        }
    }
}

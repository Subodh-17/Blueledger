package org.bluecarbon.mrv.ui.screens

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.bluecarbon.mrv.data.repository.EvidenceRepository
import org.bluecarbon.mrv.data.repository.RecordRepository
import org.bluecarbon.mrv.util.GpsReading
import org.bluecarbon.mrv.util.ImageEvidenceHelper
import org.bluecarbon.mrv.util.LocationHelper
import org.bluecarbon.mrv.util.ProcessedImageResult
import java.io.File
import java.text.SimpleDateFormat
import java.util.*
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private data class PendingCapture(
    val processed: ProcessedImageResult,
    val gps: GpsReading,
    val capturedAtMillis: Long
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EvidenceCaptureScreen(
    localRecordId: String,
    ownerUserId: String,
    recordRepo: RecordRepository,
    evidenceRepo: EvidenceRepository,
    onNavigateBack: () -> Unit,
    onQueueForSync: () -> Unit,
    gpsProvider: (suspend () -> GpsReading)? = null,
    autoRequestPermissions: Boolean = true,
    permissionChecker: ((String) -> Boolean)? = null
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val evidenceList by evidenceRepo.getEvidenceForRecord(localRecordId, ownerUserId).collectAsState(initial = emptyList())
    val hasPermission: (String) -> Boolean = remember(context, permissionChecker) {
        permissionChecker ?: { perm ->
            ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED
        }
    }

    var hasCameraPerm by remember {
        mutableStateOf(hasPermission(Manifest.permission.CAMERA))
    }
    var hasLocationPerm by remember {
        mutableStateOf(hasPermission(Manifest.permission.ACCESS_FINE_LOCATION))
    }

    var isCapturing by remember { mutableStateOf(false) }
    var isAttaching by remember { mutableStateOf(false) }
    var statusMessage by remember { mutableStateOf<String?>(null) }
    var isErrorStatus by remember { mutableStateOf(false) }
    var cameraUnavailableReason by remember { mutableStateOf<String?>(null) }
    var imageCapture by remember { mutableStateOf<ImageCapture?>(null) }
    var pendingCapture by remember { mutableStateOf<PendingCapture?>(null) }

    val fusedLocationClient = remember { LocationServices.getFusedLocationProviderClient(context) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        hasCameraPerm = grants[Manifest.permission.CAMERA] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        hasLocationPerm = grants[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

        if (!hasCameraPerm || !hasLocationPerm) {
            isErrorStatus = true
            statusMessage = when {
                !hasCameraPerm && !hasLocationPerm -> "Camera and fine location permissions are required to capture verifiable field evidence."
                !hasCameraPerm -> "Camera permission denied. Grant camera access to photograph plot evidence."
                else -> "Fine location permission denied. Grant GPS access so field coordinates are authentic."
            }
        } else {
            isErrorStatus = false
            statusMessage = null
        }
    }

    LaunchedEffect(Unit) {
        // Sweep any orphan raw capture temps left by an abrupt process kill.
        withContext(Dispatchers.IO) {
            context.cacheDir.listFiles { f -> f.name.startsWith("raw_capture_") && f.name.endsWith(".jpg") }
                ?.forEach { runCatching { it.delete() } }
        }
        if (autoRequestPermissions && (!hasCameraPerm || !hasLocationPerm)) {
            permissionLauncher.launch(
                arrayOf(Manifest.permission.CAMERA, Manifest.permission.ACCESS_FINE_LOCATION)
            )
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            pendingCapture?.processed?.file?.let { f ->
                if (f.exists()) f.delete()
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Evidence Capture") },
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
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (!hasCameraPerm || !hasLocationPerm) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
                ) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Permissions Required", fontWeight = FontWeight.Bold)
                        Text(
                            "Blue Carbon MRV requires live camera and fine GPS permissions to record authentic field evidence. Coordinates and photos are never fabricated.",
                            fontSize = 13.sp
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Button(
                                onClick = {
                                    permissionLauncher.launch(
                                        arrayOf(Manifest.permission.CAMERA, Manifest.permission.ACCESS_FINE_LOCATION)
                                    )
                                },
                                modifier = Modifier.weight(1f)
                            ) {
                                Text("Grant Camera & Location Permissions")
                            }
                            OutlinedButton(
                                onClick = {
                                    val intent = Intent(
                                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                        Uri.fromParts("package", context.packageName, null)
                                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    runCatching { context.startActivity(intent) }
                                }
                            ) {
                                Text("Open Settings")
                            }
                        }
                    }
                }
            } else if (pendingCapture != null) {
                val pending = pendingCapture!!
                val previewBitmap = remember(pending.processed.file.absolutePath) {
                    ImageEvidenceHelper.decodePreviewBitmap(pending.processed.file)
                }

                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Confirm Captured Evidence", fontWeight = FontWeight.Bold, fontSize = 16.sp)
                        if (previewBitmap != null) {
                            Image(
                                bitmap = previewBitmap.asImageBitmap(),
                                contentDescription = "Captured plot photo preview",
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(220.dp),
                                contentScale = ContentScale.Crop
                            )
                        }
                        Text(
                            "Resolution: ${pending.processed.width}x${pending.processed.height} | Size: ${pending.processed.sizeBytes / 1024} KB",
                            fontSize = 12.sp
                        )
                        Text(
                            "GPS: ${"%.5f".format(pending.gps.latitude)}, ${"%.5f".format(pending.gps.longitude)} (±${pending.gps.accuracyMeters}m)",
                            fontSize = 12.sp
                        )
                        Text(
                            "SHA-256: ${pending.processed.sha256.take(20)}...",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.primary
                        )

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            OutlinedButton(
                                onClick = {
                                    pending.processed.file.delete()
                                    pendingCapture = null
                                    isErrorStatus = false
                                    statusMessage = "Photo discarded. Ready to retake."
                                },
                                modifier = Modifier.weight(1f),
                                enabled = !isAttaching
                            ) {
                                Icon(Icons.Default.Refresh, contentDescription = null)
                                Spacer(modifier = Modifier.width(6.dp))
                                Text("Retake")
                            }
                            Button(
                                onClick = {
                                    // One attach per capture: a second tap before the first finishes is ignored.
                                    if (isAttaching) return@Button
                                    isAttaching = true
                                    scope.launch {
                                        try {
                                            val captureDate = SimpleDateFormat("yyyy-MM-dd", Locale.US)
                                                .format(Date(pending.capturedAtMillis))
                                            evidenceRepo.attachEvidence(
                                                localRecordId = localRecordId,
                                                file = pending.processed.file,
                                                kind = "FIELD_PHOTO",
                                                captureDate = captureDate,
                                                latitude = pending.gps.latitude,
                                                longitude = pending.gps.longitude,
                                                accuracyMeters = pending.gps.accuracyMeters,
                                                ownerUserId = ownerUserId
                                            )
                                            recordRepo.updateLocationIfMissing(
                                                localId = localRecordId,
                                                latitude = pending.gps.latitude,
                                                longitude = pending.gps.longitude,
                                                accuracyMeters = pending.gps.accuracyMeters,
                                                ownerUserId = ownerUserId
                                            )
                                            pendingCapture = null
                                            isErrorStatus = false
                                            statusMessage = "Photo confirmed, compressed, EXIF-tagged, and queued."
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: Exception) {
                                            // Keep the pending photo so the user can retry or retake.
                                            isErrorStatus = true
                                            statusMessage = "Could not attach photo: ${e.message ?: "storage error"}"
                                        } finally {
                                            isAttaching = false
                                        }
                                    }
                                },
                                modifier = Modifier.weight(1f),
                                enabled = !isAttaching
                            ) {
                                Icon(Icons.Default.CheckCircle, contentDescription = null)
                                Spacer(modifier = Modifier.width(6.dp))
                                Text("Confirm & Attach")
                            }
                        }
                    }
                }
            } else if (cameraUnavailableReason != null) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
                ) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Camera Hardware Unavailable", fontWeight = FontWeight.Bold)
                        Text(cameraUnavailableReason!!, fontSize = 13.sp)
                    }
                }
            } else {
                Card(modifier = Modifier.fillMaxWidth()) {
                    AndroidView(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(260.dp),
                        factory = { ctx ->
                            val previewView = PreviewView(ctx)
                            val providerFuture = ProcessCameraProvider.getInstance(ctx)
                            providerFuture.addListener({
                                try {
                                    val cameraProvider = providerFuture.get()
                                    val selector = when {
                                        cameraProvider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) -> CameraSelector.DEFAULT_BACK_CAMERA
                                        cameraProvider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) -> CameraSelector.DEFAULT_FRONT_CAMERA
                                        else -> {
                                            cameraUnavailableReason = "No back or front camera detected on this device."
                                            return@addListener
                                        }
                                    }
                                    val preview = Preview.Builder().build().also {
                                        it.setSurfaceProvider(previewView.surfaceProvider)
                                    }
                                    val capture = ImageCapture.Builder()
                                        .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
                                        .build()
                                    cameraProvider.unbindAll()
                                    cameraProvider.bindToLifecycle(lifecycleOwner, selector, preview, capture)
                                    imageCapture = capture
                                    cameraUnavailableReason = null
                                } catch (e: Exception) {
                                    cameraUnavailableReason = "Unable to initialize CameraX: ${e.message ?: "hardware error"}"
                                }
                            }, ContextCompat.getMainExecutor(ctx))
                            previewView
                        }
                    )
                }

                Button(
                    onClick = {
                        val captureUseCase = imageCapture
                        if (captureUseCase == null) {
                            isErrorStatus = true
                            statusMessage = "Camera is still initializing. Wait a moment and retry."
                            return@Button
                        }
                        isCapturing = true
                        isErrorStatus = false
                        statusMessage = "Acquiring GPS fix and capturing photo..."

                        scope.launch {
                            var rawTemp: File? = null
                            var finalFile: File? = null
                            var assignedToPending = false
                            try {
                                val reading = if (gpsProvider != null) {
                                    val r = gpsProvider.invoke()
                                    require(r.isAcceptable) { "GPS fix rejected by quality gate." }
                                    r
                                } else {
                                    acquireVerifiedGps(fusedLocationClient)
                                }

                                rawTemp = File(context.cacheDir, "raw_capture_${System.currentTimeMillis()}.jpg")
                                capturePhotoToFile(captureUseCase, context, rawTemp)

                                val capturedAt = System.currentTimeMillis()
                                val safeOwner = ownerUserId.replace(Regex("[^A-Za-z0-9_-]"), "_").ifBlank { "anon" }
                                val evidenceDir = File(context.filesDir, "evidence/user_$safeOwner").apply { mkdirs() }
                                val createdFinal = File(evidenceDir, "field_photo_$capturedAt.jpg")
                                finalFile = createdFinal
                                val src = rawTemp

                                val processed = withContext(Dispatchers.IO) {
                                    ImageEvidenceHelper.processCapturedJpeg(
                                        sourceFile = src,
                                        targetFile = createdFinal,
                                        gpsReading = reading,
                                        capturedAtMillis = capturedAt
                                    )
                                }
                                pendingCapture = PendingCapture(processed, reading, capturedAt)
                                assignedToPending = true
                                statusMessage = null
                            } catch (e: CancellationException) {
                                throw e
                            } catch (t: Throwable) {
                                isErrorStatus = true
                                statusMessage = t.message ?: "Evidence capture failed"
                            } finally {
                                withContext(NonCancellable) {
                                    rawTemp?.let { if (it.exists()) it.delete() }
                                    if (!assignedToPending) {
                                        finalFile?.let { if (it.exists()) it.delete() }
                                    }
                                }
                                isCapturing = false
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !isCapturing && imageCapture != null
                ) {
                    if (isCapturing) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        Spacer(modifier = Modifier.width(8.dp))
                        Text("Capturing...")
                    } else {
                        Icon(Icons.Default.PhotoCamera, contentDescription = null)
                        Spacer(modifier = Modifier.width(8.dp))
                        Text("Capture Geotagged Photo")
                    }
                }
            }

            if (statusMessage != null) {
                Text(
                    text = statusMessage!!,
                    fontSize = 13.sp,
                    color = if (isErrorStatus) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
                )
            }

            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Text("Plot Evidence Items (${evidenceList.size})", fontWeight = FontWeight.Bold)
                    Spacer(modifier = Modifier.height(8.dp))

                    if (evidenceList.isEmpty()) {
                        Text(
                            text = "No evidence attached yet. Capture and confirm at least one geotagged photograph to submit this monitoring record.",
                            fontSize = 13.sp,
                            color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.7f)
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.heightIn(max = 200.dp),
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

            Button(
                onClick = {
                    scope.launch {
                        recordRepo.queueForSync(localRecordId, ownerUserId)
                        onQueueForSync()
                    }
                },
                modifier = Modifier.fillMaxWidth(),
                enabled = evidenceList.isNotEmpty() && pendingCapture == null
            ) {
                Icon(Icons.Default.CloudUpload, contentDescription = null)
                Spacer(modifier = Modifier.width(8.dp))
                Text("Queue Record for Server Sync")
            }
        }
    }
}

@SuppressLint("MissingPermission")
private suspend fun acquireVerifiedGps(
    fusedLocationClient: com.google.android.gms.location.FusedLocationProviderClient
): GpsReading {
    val cts = CancellationTokenSource()
    val request = CurrentLocationRequest.Builder()
        .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
        .setMaxUpdateAgeMillis(LocationHelper.MAX_FIX_AGE_MS)
        .setDurationMillis(LocationHelper.FIX_TIMEOUT_MS)
        .build()
    val currentLoc = suspendCancellableCoroutine<android.location.Location?> { cont ->
        cont.invokeOnCancellation { cts.cancel() }
        fusedLocationClient.getCurrentLocation(request, cts.token)
            .addOnSuccessListener { loc -> if (cont.isActive) cont.resume(loc) }
            .addOnFailureListener { e -> if (cont.isActive) cont.resumeWithException(e) }
    }
    val loc = currentLoc ?: suspendCancellableCoroutine<android.location.Location?> { cont ->
        fusedLocationClient.lastLocation
            .addOnSuccessListener { last -> if (cont.isActive) cont.resume(last) }
            .addOnFailureListener { e -> if (cont.isActive) cont.resumeWithException(e) }
    } ?: throw IllegalStateException("No GPS fix within ${LocationHelper.FIX_TIMEOUT_MS / 1000}s. Ensure location is on, move to open sky and retry.")

    val reading = LocationHelper.parseReading(loc)
    if (reading.isMock) {
        throw SecurityException("Mock GPS location detected and rejected.")
    }
    if (!reading.isFresh) {
        val age = if (reading.ageMillis == LocationHelper.UNKNOWN_AGE) "of unknown age" else "${reading.ageMillis / 1000}s old"
        throw IllegalStateException("GPS fix is $age (max ${LocationHelper.MAX_FIX_AGE_MS / 1000}s). Wait for a live fix and retry.")
    }
    if (!reading.isAccurate) {
        val acc = if (reading.hasAccuracy) "±${reading.accuracyMeters}m" else "not reported"
        throw IllegalStateException("GPS accuracy $acc (max ${LocationHelper.MAX_ACCURACY_M.toInt()}m). Retry in open sky.")
    }
    if (!reading.isAcceptable) {
        throw IllegalStateException("GPS coordinates are invalid. Retry.")
    }
    return reading
}

private suspend fun capturePhotoToFile(
    imageCapture: ImageCapture,
    context: android.content.Context,
    outputFile: File
) {
    val outputOptions = ImageCapture.OutputFileOptions.Builder(outputFile).build()
    suspendCancellableCoroutine<Unit> { cont ->
        imageCapture.takePicture(
            outputOptions,
            ContextCompat.getMainExecutor(context),
            object : ImageCapture.OnImageSavedCallback {
                override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
                    if (cont.isActive) cont.resume(Unit)
                }

                override fun onError(exception: ImageCaptureException) {
                    if (cont.isActive) cont.resumeWithException(exception)
                }
            }
        )
    }
}

package org.bluecarbon.mrv.ui.screens

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.bluecarbon.mrv.data.repository.LegacyRecoveryCounts

const val LEGACY_RECOVERY_NOTICE_TAG = "legacy_recovery_notice"

internal fun legacyRecoverySummary(counts: LegacyRecoveryCounts): String {
    val parts = buildList {
        if (counts.records > 0) add("${counts.records} unsynced record${if (counts.records == 1) "" else "s"}")
        if (counts.photos > 0) add("${counts.photos} photo${if (counts.photos == 1) "" else "s"}")
    }
    return parts.joinToString(" and ")
}

/**
 * C-03: tells whoever is signed in that pre-update field data is held on this device for recovery.
 * Shows counts only; the quarantined rows stay hidden and are never synced under the current user.
 */
@Composable
fun LegacyRecoveryNotice(
    counts: LegacyRecoveryCounts,
    modifier: Modifier = Modifier,
    onOpenDetails: (() -> Unit)? = null
) {
    if (!counts.needsRecovery) return
    Card(
        modifier = modifier.fillMaxWidth().testTag(LEGACY_RECOVERY_NOTICE_TAG),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text(
                text = "Recovery needed: ${legacyRecoverySummary(counts)} from before the app update",
                fontWeight = FontWeight.Bold,
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.onErrorContainer
            )
            Text(
                text = "This data was saved before accounts were separated on this device, so it has no recorded owner. " +
                    "To protect each worker's data it is kept on this device but is not shown or synced. " +
                    "Do not uninstall the app or clear its data. Contact your administrator to recover it.",
                fontSize = 12.sp,
                color = MaterialTheme.colorScheme.onErrorContainer
            )
            if (onOpenDetails != null) {
                TextButton(onClick = onOpenDetails) { Text("View sync queue") }
            }
        }
    }
}

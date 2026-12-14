package cn.duomi77.familyparking.ui

import android.Manifest
import android.content.pm.PackageManager
import android.location.Location
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import cn.duomi77.familyparking.data.Position
import cn.duomi77.familyparking.location.captureParkingLocation
import kotlinx.coroutines.launch

@Composable
internal fun DistanceButton(point: Position, notify: (String) -> Unit) = key(point.reportId) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    fun measure() {
        busy = true
        result = null
        scope.launch {
            try {
                val here = captureParkingLocation(context.applicationContext)
                if (here == null) {
                    notify("暂时无法定位，请检查定位开关后重试")
                } else {
                    val distance = FloatArray(1)
                    Location.distanceBetween(here.latitude, here.longitude, point.latitude, point.longitude, distance)
                    result = distanceText(distance[0])
                    if (accuracyLevel(here.accuracy) in listOf(Accuracy.POOR, Accuracy.UNKNOWN)) {
                        notify("手机定位精度较低，距离仅供参考")
                    }
                }
            } catch (_: SecurityException) {
                notify("请允许前台定位后再查看距离")
            } finally {
                busy = false
            }
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (it.values.any { granted -> granted }) measure() else notify("未授权定位，仍可查看停车位置")
    }
    TextButton(
        enabled = !busy,
        contentPadding = PaddingValues(horizontal = 6.dp),
        onClick = {
            val permissions = arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
            if (permissions.any { ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED }) {
                measure()
            } else permission.launch(permissions)
        },
    ) { Text(if (busy) "正在测距…" else result ?: "查看距离") }
}

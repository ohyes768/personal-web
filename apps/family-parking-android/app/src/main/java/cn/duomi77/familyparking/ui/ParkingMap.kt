package cn.duomi77.familyparking.ui

import android.graphics.Bitmap
import com.amap.api.maps.model.CameraPosition
import cn.duomi77.familyparking.atMapCenter
import cn.duomi77.familyparking.ParkingEntry
import com.amap.api.maps.AMapOptions
import android.os.Bundle
import android.content.Context
import androidx.compose.ui.platform.LocalDensity
import com.amap.api.maps.model.BitmapDescriptorFactory
import com.amap.api.services.core.LatLonPoint
import com.amap.api.services.core.ServiceSettings
import com.amap.api.services.geocoder.GeocodeSearch
import com.amap.api.services.geocoder.RegeocodeQuery
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import cn.duomi77.familyparking.data.Position
import com.amap.api.maps.AMap
import com.amap.api.maps.CameraUpdateFactory
import com.amap.api.maps.CoordinateConverter
import com.amap.api.maps.MapView
import com.amap.api.maps.MapsInitializer
import com.amap.api.maps.model.LatLng
import com.amap.api.maps.model.MarkerOptions
import java.util.concurrent.atomic.AtomicBoolean

internal class MapCapture(private val map: AMap) {
    fun capture(onReady: (Bitmap?) -> Unit) {
        val answered = AtomicBoolean()
        fun complete(bitmap: Bitmap?) {
            if (answered.compareAndSet(false, true)) onReady(bitmap)
        }
        map.getMapScreenShot(object : AMap.OnMapScreenShotListener {
            override fun onMapScreenShot(bitmap: Bitmap?) = complete(bitmap)
            override fun onMapScreenShot(bitmap: Bitmap?, status: Int) = complete(bitmap)
        })
    }
}

private fun Position.target(context: Context): LatLng = CoordinateConverter(context)
    .from(CoordinateConverter.CoordType.GPS)
    .coord(LatLng(latitude, longitude)).convert()

private fun initialize(context: Context) {
    MapsInitializer.updatePrivacyShow(context, true, true)
    MapsInitializer.updatePrivacyAgree(context, true)
    MapsInitializer.setProtocol(MapsInitializer.HTTPS)
}

// Only called after the user has enabled map and address services.
internal suspend fun addressOf(context: Context, position: Position): String? = withContext(Dispatchers.IO) {
    try {
        initialize(context)
        ServiceSettings.updatePrivacyShow(context, true, true)
        ServiceSettings.updatePrivacyAgree(context, true)
        val target = position.target(context)
        val query = RegeocodeQuery(LatLonPoint(target.latitude, target.longitude), 150f, GeocodeSearch.AMAP)
        GeocodeSearch(context).getFromLocation(query)?.formatAddress?.takeIf { it.isNotBlank() }
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (_: Exception) { null }
}

@Composable
internal fun ParkingMap(
    position: Position,
    color: Int,
    picture: Bitmap,
    previous: Position? = null,
    onMoving: () -> Unit = {},
    onPicked: ((Position?) -> Unit)? = null,
    centerRequest: Int = 0,
    snapshot: Boolean = false,
    onCaptureReady: (MapCapture?) -> Unit = {},
) {
    val density = LocalDensity.current.density
    val zoom = ParkingEntry(pick = onPicked != null).zoom
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val pick by rememberUpdatedState(onPicked)
    val moving by rememberUpdatedState(onMoving)
    val latest by rememberUpdatedState(position)
    val notifyReady by rememberUpdatedState(onCaptureReady)
    val view = remember(position.reportId) {
        runCatching {
            initialize(context.applicationContext)
            MapView(context).apply { onCreate(Bundle()) }
        }.getOrNull()
    }

    if (view == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text("地图暂不可用")
        }
        return
    }

    DisposableEffect(view, lifecycle) {
        val map = view.map
        var active = true
        map.uiSettings.setZoomControlsEnabled(!snapshot)
        if (!snapshot) map.uiSettings.setZoomPosition(AMapOptions.ZOOM_POSITION_RIGHT_CENTER)
        map.uiSettings.setAllGesturesEnabled(!snapshot)
        fun marker(point: Position, historical: Boolean) {
            val bitmap = vehicleMarker(picture, color, density, historical)
            map.addMarker(MarkerOptions().position(point.target(context))
                .icon(BitmapDescriptorFactory.fromBitmap(bitmap)).anchor(0.5f, 33f / 38f))
        }
        previous?.let { marker(it, historical = true) }
        if (onPicked == null) marker(position, historical = !snapshot)
        else {
            map.uiSettings.setTiltGesturesEnabled(false)
            map.uiSettings.setRotateGesturesEnabled(false)
            var touched = false
            map.setOnMapTouchListener { touched = true }
            map.setOnCameraChangeListener(object : AMap.OnCameraChangeListener {
                override fun onCameraChange(camera: CameraPosition) {
                    if (active && touched) moving()
                }
                override fun onCameraChangeFinish(camera: CameraPosition) {
                    if (!active || !touched) return
                    val center = camera.target
                    val selected = runCatching {
                        latest.atMapCenter(center.latitude, center.longitude) { candidate ->
                            val mapped = candidate.target(context)
                            candidate.copy(latitude = mapped.latitude, longitude = mapped.longitude)
                        }
                    }.getOrNull()
                    pick?.invoke(selected)
                }
            })
        }
        map.moveCamera(CameraUpdateFactory.newLatLngZoom(position.target(context), zoom))
        map.setOnMapLoadedListener { if (active) notifyReady(MapCapture(map)) }

        var resumed = false
        fun resumeMap() { if (!resumed) { view.onResume(); resumed = true } }
        fun pauseMap() { if (resumed) { view.onPause(); resumed = false } }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> resumeMap()
                Lifecycle.Event.ON_PAUSE -> pauseMap()
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) resumeMap()
        onDispose {
            active = false
            notifyReady(null)
            lifecycle.removeObserver(observer)
            pauseMap()
            view.onDestroy()
        }
    }

    LaunchedEffect(view, centerRequest) {
        if (centerRequest > 0) view.map.moveCamera(CameraUpdateFactory.newLatLngZoom(position.target(context), zoom))
    }
    AndroidView(factory = { view }, modifier = Modifier.fillMaxSize())
}

private fun vehicleMarker(picture: Bitmap, tint: Int, density: Float, historical: Boolean): Bitmap {
    val bitmap = androidx.core.graphics.createBitmap((56 * density).toInt(), (38 * density).toInt())
    val canvas = android.graphics.Canvas(bitmap)
    canvas.scale(density, density)
    val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG or android.graphics.Paint.FILTER_BITMAP_FLAG)
    val scale = minOf(56f / picture.width, 28f / picture.height)
    val width = picture.width * scale
    val height = picture.height * scale
    if (historical) {
        // Keep highlights and shadows visible on both black and white vehicles.
        paint.colorFilter = android.graphics.ColorMatrixColorFilter(floatArrayOf(
            .13f, .43f, .04f, 0f, 48f,
            .13f, .43f, .04f, 0f, 48f,
            .13f, .43f, .04f, 0f, 48f,
            0f, 0f, 0f, 1f, 0f,
        ))
    }
    canvas.drawBitmap(picture, null, android.graphics.RectF(28 - width / 2, 28 - height, 28 + width / 2, 28f), paint)
    paint.colorFilter = null
    paint.color = android.graphics.Color.WHITE
    canvas.drawCircle(28f, 33f, 5f, paint)
    paint.color = if (historical) 0xFF626970.toInt() else tint
    canvas.drawCircle(28f, 33f, 3.5f, paint)
    return bitmap
}

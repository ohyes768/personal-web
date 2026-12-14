package cn.duomi77.familyparking.location

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.CancellationSignal
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

suspend fun captureParkingLocation(context: Context): Location? {
    val manager = context.getSystemService(LocationManager::class.java)
    if (!LocationManagerCompat.isLocationEnabled(manager)) return null
    val hasFine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    return withTimeoutOrNull(16_000) {
        chooseFix(
            gps = { if (hasFine) currentLocation(context, manager, LocationManager.GPS_PROVIDER) else null },
            network = { currentLocation(context, manager, LocationManager.NETWORK_PROVIDER) },
            accuracy = { if (it.hasAccuracy()) it.accuracy else Float.POSITIVE_INFINITY },
        )
    }
}

internal suspend fun <T : Any> chooseFix(
    gps: suspend () -> T?,
    network: suspend () -> T?,
    accuracy: (T) -> Float,
): T? = coroutineScope {
    val results = Channel<T?>(capacity = 2)
    val requests = listOf(gps, network).map { request -> launch { results.send(request()) } }
    try {
        val first = results.receive() ?: return@coroutineScope results.receive()
        if (accuracy(first) <= 15f) return@coroutineScope first
        // Give a more precise fix a short chance before committing to the map center.
        val second = withTimeoutOrNull(750) { results.receive() }
        if (second != null && accuracy(second) < accuracy(first)) second else first
    } finally {
        requests.forEach { it.cancel() }
    }
}

private suspend fun currentLocation(context: Context, manager: LocationManager, provider: String): Location? {
    val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION)
    val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
    if (fine != PackageManager.PERMISSION_GRANTED && coarse != PackageManager.PERMISSION_GRANTED) return null
    if (!manager.allProviders.contains(provider) || !manager.isProviderEnabled(provider)) return null
    return suspendCancellableCoroutine { continuation ->
        val signal = CancellationSignal()
        continuation.invokeOnCancellation { signal.cancel() }
        try {
            LocationManagerCompat.getCurrentLocation(
                manager, provider, signal, ContextCompat.getMainExecutor(context),
            ) { location ->
                if (continuation.isActive) continuation.resume(location)
            }
        } catch (_: SecurityException) {
            if (continuation.isActive) continuation.resume(null)
        } catch (_: IllegalArgumentException) {
            if (continuation.isActive) continuation.resume(null)
        }
    }
}

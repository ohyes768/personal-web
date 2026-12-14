package cn.duomi77.familyparking

import kotlinx.coroutines.flow.MutableStateFlow
import java.time.Instant
import java.util.Locale

import cn.duomi77.familyparking.data.Position
import cn.duomi77.familyparking.data.PendingReport
import cn.duomi77.familyparking.data.Vehicle

internal class ParkingEntry(val pick: Boolean = true) {
    val zoom = if (pick) 18.5f else 17f
}

internal fun detailPoint(recording: Boolean, reported: Position?, fix: Position?): Position? =
    if (recording) fix else reported

internal fun Vehicle.savedPosition(queue: List<PendingReport>): Position? {
    val local = queue.filter { it.vehicleId == id && it.error == null }.maxByOrNull { it.capturedMillis }
    return if (local != null && isNewerTime(local.capturedAt, position?.capturedAt)) local.position() else position
}

internal fun Position.coordinates() = String.format(Locale.US, "%.5f, %.5f", latitude, longitude)

internal fun isNewerTime(candidate: String, current: String?): Boolean =
    current == null || Instant.parse(candidate).isAfter(Instant.parse(current))

internal fun isRetriableUpload(status: Int): Boolean =
    status == 408 || status == 429 || status in 500..599


// A second tap must not enqueue a new report for the same location fix.
internal fun <T : Any> MutableStateFlow<T?>.takeOnce(): T? {
    val current = value ?: return null
    return current.takeIf { compareAndSet(current, null) }
}

// Invert the SDK projection used by the marker. NAS coordinates stay in WGS84.
internal fun Position.atMapCenter(lat: Double, lon: Double, project: (Position) -> Position?): Position? {
    fun valid(y: Double, x: Double) = y in -90.0..90.0 && x in -180.0..180.0
    if (!valid(lat, lon)) return null
    var guess = this
    repeat(7) {
        val mapped = project(guess) ?: return null
        if (!valid(mapped.latitude, mapped.longitude)) return null
        val dy = lat - mapped.latitude
        val dx = lon - mapped.longitude
        if (maxOf(kotlin.math.abs(dy), kotlin.math.abs(dx)) < 0.000001) return guess
        guess = copy(latitude = guess.latitude + dy, longitude = guess.longitude + dx)
        if (!valid(guess.latitude, guess.longitude)) return null
    }
    return null
}

package cn.duomi77.familyparking.data

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.room.withTransaction
import cn.duomi77.familyparking.isNewerTime
import java.time.Instant
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

private val Context.vehiclePreferences by preferencesDataStore(name = "vehicle_selection")
private val selectedKey = stringPreferencesKey("vehicle_id")
private val lastSyncKey = stringPreferencesKey("last_vehicle_list_sync")

class ParkingRepository(
    private val context: Context,
    private val database: ParkingDatabase,
    val api: ParkingApi?,
) {
    private val dao = database.parking()
    private val reads = Mutex()
    val vehicles = dao.vehicles()
    val queue = dao.queue()
    val selected = context.vehiclePreferences.data.map { it[selectedKey] }
    val lastSync = context.vehiclePreferences.data.map { it[lastSyncKey] }

    suspend fun refresh() {
        val service = api ?: return
        reads.withLock {
            val cars = service.vehicles().vehicles
            database.withTransaction {
                cars.forEach { merge(it.vehicle()) }
                if (cars.isEmpty()) dao.clearVehicles()
                else dao.deleteOtherVehicles(cars.map { it.id })
            }
            context.vehiclePreferences.edit { it[lastSyncKey] = Instant.now().toString() }
        }
    }

    suspend fun select(id: String): Boolean = reads.withLock {
        if (dao.vehicle(id) == null) {
            val service = api ?: return@withLock false
            val vehicle = service.vehicle(id).vehicle()
            database.withTransaction { merge(vehicle) }
        }
        context.vehiclePreferences.edit { it[selectedKey] = id }
        true
    }

    suspend fun registerPending(report: PendingReport) = dao.enqueue(report)
    suspend fun pending(id: String) = dao.pending(id)
    suspend fun scheduledIds() = dao.scheduledIds()
    suspend fun dismiss(id: String) = dao.deleteReport(id)
    suspend fun markFailed(id: String, message: String) = dao.fail(id, message)

    suspend fun finish(report: PendingReport, result: Position) {
        database.withTransaction {
            dao.vehicle(report.vehicleId)?.let { merge(it.copy(position = result)) }
            dao.deleteReport(report.reportId)
        }
    }

    private suspend fun merge(incoming: Vehicle) {
        val current = dao.vehicle(incoming.id)
        val update = incoming.position
        val latest = when {
            current?.position == null -> update
            update != null && isNewerTime(update.capturedAt, current.position.capturedAt) -> update
            else -> current.position
        }
        dao.upsert(incoming.copy(position = latest))
    }
}

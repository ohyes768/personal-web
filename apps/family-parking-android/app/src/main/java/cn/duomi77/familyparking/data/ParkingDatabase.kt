package cn.duomi77.familyparking.data

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

data class Position(
    val reportId: String,
    val latitude: Double,
    val longitude: Double,
    val capturedAt: String,
    val note: String?,
)

@Entity(tableName = "vehicles")
data class Vehicle(
    @PrimaryKey val id: String,
    val name: String,
    @Embedded(prefix = "position_") val position: Position?,
)

@Entity(tableName = "parking_queue")
data class PendingReport(
    @PrimaryKey val reportId: String,
    val vehicleId: String,
    val latitude: Double,
    val longitude: Double,
    val capturedAt: String,
    val capturedMillis: Long,
    val note: String?,
    val error: String? = null,
) {
    fun position() = Position(reportId, latitude, longitude, capturedAt, note)
}

@Dao
interface ParkingDao {
    @Query("SELECT * FROM vehicles ORDER BY name COLLATE NOCASE, id")
    fun vehicles(): Flow<List<Vehicle>>

    @Query("SELECT * FROM vehicles WHERE id = :id")
    suspend fun vehicle(id: String): Vehicle?

    @Upsert
    suspend fun upsert(vehicle: Vehicle)

    @Query("DELETE FROM vehicles WHERE id NOT IN (:ids)")
    suspend fun deleteOtherVehicles(ids: List<String>)

    @Query("DELETE FROM vehicles")
    suspend fun clearVehicles()

    @Query("SELECT * FROM parking_queue ORDER BY capturedMillis DESC, reportId")
    fun queue(): Flow<List<PendingReport>>

    @Query("SELECT * FROM parking_queue WHERE reportId = :id AND error IS NULL")
    suspend fun pending(id: String): PendingReport?

    @Query("SELECT reportId FROM parking_queue WHERE error IS NULL")
    suspend fun scheduledIds(): List<String>

    @Insert
    suspend fun enqueue(report: PendingReport)

    @Query("DELETE FROM parking_queue WHERE reportId = :id")
    suspend fun deleteReport(id: String)

    @Query("UPDATE parking_queue SET error = :error WHERE reportId = :id")
    suspend fun fail(id: String, error: String)
}

@Database(entities = [Vehicle::class, PendingReport::class], version = 1)
abstract class ParkingDatabase : RoomDatabase() {
    abstract fun parking(): ParkingDao
}

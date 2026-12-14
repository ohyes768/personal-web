package cn.duomi77.familyparking.data

import com.google.gson.annotations.SerializedName
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.PUT
import retrofit2.http.Path

data class PositionDto(
    @SerializedName("report_id") val id: String,
    val latitude: Double,
    val longitude: Double,
    @SerializedName("captured_at") val time: String,
    val note: String?,
) {
    fun position() = Position(id, latitude, longitude, time, note)
}

data class VehicleDto(
    @SerializedName("vehicle_id") val id: String,
    @SerializedName("display_name") val name: String,
    @SerializedName("latest_parking") val latest: PositionDto?,
) {
    fun vehicle() = Vehicle(id, name, latest?.position())
}

data class VehiclesDto(val vehicles: List<VehicleDto>)

data class SubmitDto(
    val outcome: String,
    @SerializedName("latest_parking") val latest: PositionDto,
)

interface ParkingApi {
    @GET("api/parking/v1/vehicles")
    suspend fun vehicles(): VehiclesDto

    @GET("api/parking/v1/vehicles/{id}")
    suspend fun vehicle(@Path("id") id: String): VehicleDto

    @PUT("api/parking/v1/vehicles/{id}/latest-parking")
    suspend fun submit(@Path("id") id: String, @Body payload: PositionDto): SubmitDto
}

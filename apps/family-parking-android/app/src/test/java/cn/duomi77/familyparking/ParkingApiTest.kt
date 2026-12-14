package cn.duomi77.familyparking

import cn.duomi77.familyparking.data.ParkingApi
import cn.duomi77.familyparking.data.PositionDto
import com.google.gson.JsonParser
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

class ParkingApiTest {
    private val jsonType = "application/json".toMediaType()

    @Test fun decodesAnUnreportedVehicle() = runBlocking {
        val api = client { request ->
            assertEquals("/api/parking/v1/vehicles", request.url.encodedPath)
            """{"vehicles":[{"vehicle_id":"car","display_name":"家用车","latest_parking":null}]}"""
        }
        val vehicle = api.vehicles().vehicles.single().vehicle()
        assertEquals("car", vehicle.id)
        assertEquals("家用车", vehicle.name)
        assertNull(vehicle.position)
    }

    @Test fun writesStableReportAndUsesCurrentServerPosition() = runBlocking {
        val api = client { request ->
            assertEquals("PUT", request.method)
            assertEquals("/api/parking/v1/vehicles/car/latest-parking", request.url.encodedPath)
            val buffer = Buffer()
            requireNotNull(request.body).writeTo(buffer)
            val body = JsonParser.parseString(buffer.readUtf8()).asJsonObject
            assertEquals("offline-report", body["report_id"].asString)
            assertEquals("2026-12-10T09:30:00Z", body["captured_at"].asString)
            """{"outcome":"stale","latest_parking":{"report_id":"current","latitude":31.2,"longitude":121.4,"captured_at":"2026-12-10T09:35:00Z","received_at":"2026-12-10T09:35:01Z","note":"B2"}}"""
        }
        val result = api.submit("car", PositionDto("offline-report", 31.3, 121.4, "2026-12-10T09:30:00Z", null))
        assertEquals("stale", result.outcome)
        assertEquals("current", result.latest.position().reportId)
        assertEquals("B2", result.latest.position().note)
    }

    private fun client(reply: (okhttp3.Request) -> String): ParkingApi {
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            Response.Builder()
                .request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body(reply(request).toResponseBody(jsonType))
                .build()
        }.build()
        return Retrofit.Builder()
            .baseUrl("https://parking.example.test/")
            .client(http)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(ParkingApi::class.java)
    }
}

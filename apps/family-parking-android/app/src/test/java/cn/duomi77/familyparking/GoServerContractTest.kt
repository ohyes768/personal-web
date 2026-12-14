package cn.duomi77.familyparking

import cn.duomi77.familyparking.data.ParkingApi
import cn.duomi77.familyparking.data.PositionDto
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test
import retrofit2.HttpException
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID

/**
 * Live contract test against a real Go `parking serve` (the production implementation).
 *
 * Uses the same Retrofit + GsonConverterFactory stack ParkingApplication builds, so it proves
 * the exact wire bytes the Go server emits are accepted by the App's DTOs, and that every
 * outcome the server can produce maps onto the App's decision table in ParkingUploadWorker.
 *
 * Opt-in. Never point it at production — the test writes positions. Against a throwaway
 * instance (the vehicle must be registered with the name "gson-probe"):
 *   parking add --name gson-probe --qr <tmp>/q.png --data-dir <tmp>
 *   parking serve --addr 127.0.0.1:18113 --data-dir <tmp>
 *   PARKING_GO_LIVE_URL=http://127.0.0.1:18113 PARKING_GO_LIVE_VEHICLE=<uuid> ./gradlew :app:testDebugUnitTest
 */
class GoServerContractTest {
    private val liveUrl: String? = System.getenv("PARKING_GO_LIVE_URL")?.trim()?.takeIf { it.isNotEmpty() }

    private fun liveApi(): ParkingApi = Retrofit.Builder()
        .baseUrl(requireNotNull(liveUrl).trimEnd('/') + "/")
        .client(OkHttpClient.Builder().build())
        .addConverterFactory(GsonConverterFactory.create())
        .build()
        .create(ParkingApi::class.java)

    @Test fun goServerSpeaksTheAppDialect() = runBlocking {
        assumeTrue("PARKING_GO_LIVE_URL not set; live Go contract test skipped", liveUrl != null)
        val vehicleId = requireNotNull(
            System.getenv("PARKING_GO_LIVE_VEHICLE")?.trim()?.takeIf { it.isNotEmpty() }
        ) { "PARKING_GO_LIVE_VEHICLE not set" }
        val api = liveApi()

        // 1. List + single read: DTO field names and equality between list and single views.
        val listed = api.vehicles().vehicles.single { it.id == vehicleId }
        assertEquals("gson-probe", listed.name)
        val single = api.vehicle(vehicleId)
        assertEquals(listed.id, single.id)
        assertEquals(listed.name, single.name)
        assertEquals(listed.latest, single.latest)

        // 2. Applied: Gson sends Double as 0.0; Go echoes 0 and Gson reads it back as 0.0.
        //    The server stores microseconds, so a nanosecond-precision Instant is truncated
        //    on capture but parses back to the same instant at microsecond resolution —
        //    exactly what the App's isNewerTime(Instant.parse) comparison needs.
        val appliedAt = Instant.now().toString()
        val appliedReport = UUID.randomUUID().toString()
        val applied = api.submit(vehicleId, PositionDto(appliedReport, 0.0, 12.5, appliedAt, "live-contract"))
        assertEquals("applied", applied.outcome)
        val appliedPosition = applied.latest.position()
        assertEquals(appliedReport, appliedPosition.reportId)
        assertEquals(0.0, appliedPosition.latitude, 0.0)
        assertEquals(12.5, appliedPosition.longitude, 0.0)
        assertEquals("live-contract", appliedPosition.note)
        assertEquals(Instant.parse(appliedAt).truncatedTo(ChronoUnit.MICROS), Instant.parse(appliedPosition.capturedAt))

        // 3. Duplicate: byte-identical replay (App retries after a lost response) → same record.
        //    The replay must carry the server-normalised timestamp (microseconds), which is
        //    what the App stores locally and would resend after a lost response.
        val normalisedAt = appliedPosition.capturedAt
        val dup = api.submit(vehicleId, PositionDto(appliedReport, 0.0, 12.5, normalisedAt, "live-contract"))
        assertEquals("duplicate", dup.outcome)
        assertEquals(appliedReport, dup.latest.position().reportId)
        assertEquals(normalisedAt, dup.latest.position().capturedAt)
        assertEquals(applied.latest, dup.latest)

        // 4. Conflict: same report_id, different content → 409.
        try {
            api.submit(vehicleId, PositionDto(appliedReport, 0.0, 12.5, appliedAt, "changed"))
            fail("expected 409")
        } catch (e: HttpException) {
            assertEquals(409, e.code())
        }

        // 5. Stale: older captured_at under a fresh report_id → 200 stale, server record returned.
        val stale = api.submit(
            vehicleId,
            PositionDto(UUID.randomUUID().toString(), 1.0, 2.0, Instant.parse(appliedAt).minusSeconds(600).toString(), null),
        )
        assertEquals("stale", stale.outcome)
        assertEquals(applied.latest, stale.latest)

        // 6. Future beyond 5 minutes → 422.
        try {
            api.submit(vehicleId, PositionDto(UUID.randomUUID().toString(), 1.0, 2.0, Instant.now().plusSeconds(3600).toString(), null))
            fail("expected 422")
        } catch (e: HttpException) {
            assertEquals(422, e.code())
        }

        // 7. Unknown vehicle → 404.
        try {
            api.submit("00000000-0000-4000-8000-00000000dead", PositionDto(UUID.randomUUID().toString(), 1.0, 2.0, Instant.now().toString(), null))
            fail("expected 404")
        } catch (e: HttpException) {
            assertEquals(404, e.code())
        }

        // 8. Stale / duplicate / 422 / 404 must not have moved the record.
        val after = api.vehicle(vehicleId)
        assertEquals(applied.latest, after.latest)
    }
}

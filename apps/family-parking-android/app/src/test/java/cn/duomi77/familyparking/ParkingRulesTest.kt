package cn.duomi77.familyparking

import cn.duomi77.familyparking.data.Position
import cn.duomi77.familyparking.data.PendingReport
import cn.duomi77.familyparking.data.Vehicle
import org.junit.Assert.*
import org.junit.Test
import cn.duomi77.familyparking.location.chooseFix
import kotlinx.coroutines.*

class ParkingRulesTest {
    @Test fun fastNetworkFixDoesNotWaitForGpsTimeout() = runBlocking {
        var cancelled = false
        val result = withTimeout(3000) {
            chooseFix<Int>(
                gps = { try { awaitCancellation() } finally { cancelled = true } },
                network = { 45 }, accuracy = { it.toFloat() },
            )
        }
        assertEquals(45, result)
        assertTrue(cancelled)
    }

    @Test fun prefersNearbyBetterFixAndIgnoresMissingProviders() = runBlocking {
        assertEquals(5, chooseFix({ delay(40); 5 }, { 80 }, Int::toFloat))
        assertEquals(35, chooseFix({ null }, { 35 }, Int::toFloat))
        assertNull(chooseFix({ null }, { null }, Int::toFloat))
    }

    @Test fun vehicleCardOpensCloseUpPickerByDefault() {
        val entry = ParkingEntry()
        assertTrue(entry.pick)
        assertTrue(entry.zoom > 17f)
        val saved = ParkingEntry(pick = false)
        assertFalse(saved.pick)
        assertEquals(17f, saved.zoom, 0f)
    }

    @Test fun adjustedPointRoundTripsThroughMapProjectionAndKeepsReportIdentity() {
        fun project(p: Position) = p.copy(latitude = p.latitude + 0.003 + (p.latitude - 31) * .002,
            longitude = p.longitude + .005)
        val target = fix.copy(latitude = 31.001, longitude = 120.002)
        val center = project(target)
        val point = requireNotNull(fix.atMapCenter(center.latitude, center.longitude, ::project))
        assertEquals(target.latitude, point.latitude, .000001)
        assertEquals(target.longitude, point.longitude, .000001)
        assertEquals(fix, point.copy(latitude = fix.latitude, longitude = fix.longitude))
        assertEquals(fix, fix.atMapCenter(project(fix).latitude, project(fix).longitude, ::project))
    }

    @Test fun invalidOrUnstableProjectionCannotBeSaved() {
        assertNull(fix.atMapCenter(Double.NaN, 120.0) { it })
        assertNull(fix.atMapCenter(30.0, 181.0) { it })
        assertNull(fix.atMapCenter(31.001, 120.0) { fix })
        assertNull(fix.atMapCenter(31.001, 120.0) { null })
    }

    private val previous = Position("stored", 30.0, 120.0, "2026-12-10T12:00:00Z", "B2")
    private val fix = previous.copy(reportId = "fix", latitude = 31.0, note = null)

    @Test fun oneTapConsumesOnlyOneFixWithoutReusingPreviousNote() {
        val draft = kotlinx.coroutines.flow.MutableStateFlow<Position?>(fix)
        assertEquals(fix, draft.takeOnce())
        assertNull(draft.takeOnce())
        assertNull(fix.note)
        assertEquals("B2", previous.note)
    }

    @Test fun sharingUsesSavedRecordEvenWhilePicking() {
        val car = Vehicle("one", "test", previous)
        assertEquals(fix, detailPoint(true, car.position, fix))
        assertEquals(previous, car.savedPosition(emptyList()))
        assertNull(car.copy(position = null).savedPosition(emptyList()))
        val pending = PendingReport("new", car.id, 32.0, 120.0, "2026-12-10T13:00:00Z", 123L, null)
        assertEquals(pending.position(), car.savedPosition(listOf(pending)))
        assertEquals(previous, car.savedPosition(listOf(pending.copy(error = "failed"),
            pending.copy(vehicleId = "two"), pending.copy(capturedAt = "2026-12-10T11:00:00Z"))))
    }

    @Test fun viewingUsesOnlyTheReportedPoint() {
        assertEquals(previous, detailPoint(false, previous, fix))
        assertNull(detailPoint(false, null, fix))
    }

    @Test fun recordingNeverFallsBackToThePreviousPoint() {
        assertNull(detailPoint(true, previous, null))
        assertEquals(fix, detailPoint(true, previous, fix))
    }

    @Test fun comparesActualTimesAndRetainsAuthoritativeTie() {
        assertTrue(isNewerTime("2026-12-10T09:30:00.000001Z", "2026-12-10T17:30:00+08:00"))
        assertFalse(isNewerTime("2026-12-10T09:30:00Z", "2026-12-10T17:30:00+08:00"))
        assertTrue(isNewerTime("2026-12-10T09:30:00Z", null))
    }

    @Test fun classifiesRetriesWithoutRepeatingInvalidRequests() {
        assertTrue(isRetriableUpload(429))
        assertTrue(isRetriableUpload(503))
        assertFalse(isRetriableUpload(409))
        assertFalse(isRetriableUpload(422))
    }
}

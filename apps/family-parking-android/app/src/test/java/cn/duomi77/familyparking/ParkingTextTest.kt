package cn.duomi77.familyparking

import cn.duomi77.familyparking.ui.*
import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.*
import org.junit.Test

class ParkingTextTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = Instant.parse("2026-12-13T08:32:00Z")

    @Test fun relativeTimesUseLocalCalendarDays() {
        assertEquals("今天 14:32 · 2小时前", parkingTime("2026-12-13T06:32:00Z", now, zone))
        assertEquals("昨天 23:59", parkingTime("2026-12-12T15:59:00Z", now, zone))
        assertEquals("3天前 09:30", parkingTime("2026-12-10T01:30:00Z", now, zone))
        assertEquals("11月20日 12:00 · 23天前", parkingTime("2026-11-20T04:00:00Z", now, zone))
        assertEquals("2026年12月13日 16:32", shareTime(now.toString(), zone))
    }

    @Test fun staleAndSyncBoundaries() {
        assertFalse(isOld("2026-12-06T08:32:00Z", now))
        assertTrue(isOld("2026-12-06T08:31:59Z", now))
        assertEquals("刚刚同步", syncTime(now.toString(), now))
        assertEquals("5分钟前同步", syncTime(now.minusSeconds(300).toString(), now))
        assertEquals("尚未同步", syncTime(null, now))
    }

    @Test fun positioningAndDistanceThresholds() {
        assertEquals(Accuracy.UNKNOWN, accuracyLevel(null))
        assertEquals(Accuracy.GOOD, accuracyLevel(15f))
        assertEquals(Accuracy.FAIR, accuracyLevel(15.1f))
        assertEquals(Accuracy.FAIR, accuracyLevel(50f))
        assertEquals(Accuracy.POOR, accuracyLevel(51f))
        assertEquals("直线距离不足 10 米", distanceText(5f))
        assertEquals("直线约 350 米", distanceText(350f))
        assertEquals("直线约 1.2 公里", distanceText(1200f))
    }
}

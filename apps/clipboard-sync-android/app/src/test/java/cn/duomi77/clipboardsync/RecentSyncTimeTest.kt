package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.ui.JUST_NOW_THRESHOLD_MS
import cn.duomi77.clipboardsync.ui.formatRecentSyncTime
import cn.duomi77.clipboardsync.ui.justNowRemainingMs
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

class RecentSyncTimeTest {
    private val atMillis = Instant.parse("2026-12-18T13:05:00Z").toEpochMilli()

    @Test fun latestWithinThresholdShowsJustNow() {
        assertEquals(
            "刚刚",
            formatRecentSyncTime(atMillis, isLatest = true, nowMillis = atMillis + JUST_NOW_THRESHOLD_MS - 1, zoneId = ZoneOffset.UTC),
        )
    }

    @Test fun latestAtOrAfterThresholdShowsClockTime() {
        assertEquals(
            "13:05",
            formatRecentSyncTime(atMillis, isLatest = true, nowMillis = atMillis + JUST_NOW_THRESHOLD_MS, zoneId = ZoneOffset.UTC),
        )
    }

    @Test fun nonLatestAlwaysShowsClockTime() {
        assertEquals(
            "13:05",
            formatRecentSyncTime(atMillis, isLatest = false, nowMillis = atMillis + 5_000L, zoneId = ZoneOffset.UTC),
        )
    }

    @Test fun remainingMsCountsDownToZeroAtThreshold() {
        assertEquals(25_000L, justNowRemainingMs(atMillis, atMillis + 35_000L))
        assertEquals(0L, justNowRemainingMs(atMillis, atMillis + JUST_NOW_THRESHOLD_MS))
        assertEquals(0L, justNowRemainingMs(atMillis, atMillis + JUST_NOW_THRESHOLD_MS + 10_000L))
        assertEquals(JUST_NOW_THRESHOLD_MS, justNowRemainingMs(atMillis, atMillis - 5_000L))
    }
}

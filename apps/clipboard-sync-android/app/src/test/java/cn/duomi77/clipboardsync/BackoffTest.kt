package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.sync.Backoff
import org.junit.Assert.assertEquals
import org.junit.Test

class BackoffTest {
    @Test fun stepsThroughSequenceWithCapAndJitter() {
        val backoff = Backoff(jitter = { 0.1 })
        val delays = (1..9).map { backoff.next() }
        assertEquals(listOf(1, 2, 3, 4, 5, 6, 7, 7, 7), delays.map { it.first })
        assertEquals(listOf(1100L, 2200L, 4400L, 8800L, 17600L, 33000L, 66000L, 66000L, 66000L), delays.map { it.second })
    }

    @Test fun resetRestartsSequence() {
        val backoff = Backoff(jitter = { 0.0 })
        backoff.next(); backoff.next(); backoff.next()
        backoff.reset()
        assertEquals(1 to 1000L, backoff.next())
    }
}

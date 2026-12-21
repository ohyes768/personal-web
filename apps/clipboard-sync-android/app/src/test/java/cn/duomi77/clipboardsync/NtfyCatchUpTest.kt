package cn.duomi77.clipboardsync

import android.app.Notification
import cn.duomi77.clipboardsync.background.NtfyCatchUp
import cn.duomi77.clipboardsync.background.isNtfyMessage
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NtfyCatchUpTest {
    @Test fun onlyOrdinaryNtfyMessagesTrigger() {
        assertTrue(isNtfyMessage("io.heckel.ntfy") { 0 })
        assertFalse(isNtfyMessage("other") { error("unrelated notification accessed") })
        for (flag in listOf(Notification.FLAG_ONGOING_EVENT, Notification.FLAG_FOREGROUND_SERVICE, Notification.FLAG_GROUP_SUMMARY)) {
            assertFalse(isNtfyMessage("io.heckel.ntfy") { flag or Notification.FLAG_AUTO_CANCEL })
        }

    }

    @Test fun burstDuringReceiveQueuesOneMoreQuery() = runTest {
        var calls = 0
        lateinit var queue: NtfyCatchUp
        queue = NtfyCatchUp({ true }, { false }) {
            if (++calls == 1) repeat(10) { queue.trigger() }
        }
        backgroundScope.launch { queue.run() }
        queue.trigger()
        yield()
        assertEquals(2, calls)
    }

    @Test fun lockedBurstWaitsForUnlockAndRevocationBlocksInFlightWrite() = runTest {
        var enabled = true
        var locked = true
        var calls = 0
        val queue = NtfyCatchUp({ enabled }, { locked }) { canWrite ->
            calls++
            enabled = false
            assertFalse(canWrite())
        }
        backgroundScope.launch { queue.run() }
        repeat(10) { queue.trigger() }
        yield()
        assertEquals(0, calls)
        locked = false
        queue.onUnlock()
        yield()
        assertEquals(1, calls)
        queue.trigger()
        yield()
        assertEquals(1, calls)
    }

    @Test fun lockDuringRequestPreservesOneFollowUpWithoutAnotherNotification() = runTest {
        var locked = false
        var calls = 0
        val queue = NtfyCatchUp({ true }, { locked }) { canWrite ->
            calls++
            locked = calls == 1
            assertEquals(!locked, canWrite())
        }
        backgroundScope.launch { queue.run() }
        queue.trigger()
        yield()
        locked = false
        queue.onUnlock()
        yield()
        queue.onUnlock()
        yield()
        assertEquals(2, calls)
    }
}

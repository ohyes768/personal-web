package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.NtfyEvent
import cn.duomi77.clipboardsync.network.NtfyEvents
import cn.duomi77.clipboardsync.network.NtfyStream
import cn.duomi77.clipboardsync.network.StreamOutcome
import cn.duomi77.clipboardsync.sync.AutoReceiveLoop
import cn.duomi77.clipboardsync.sync.Backoff
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AutoReceiveLoopDualTopicTest {
    private class Script(
        events: List<NtfyEvent>,
        private val hang: Boolean = true,
    ) : NtfyStream {
        private val queue = Collections.synchronizedList(events.toMutableList())
        @Volatile private var cancelled = false

        override fun open(onEvent: (NtfyEvent) -> Unit): StreamOutcome {
            while (true) {
                val next = synchronized(queue) { queue.removeFirstOrNull() }
                if (next == null) {
                    if (!hang) return StreamOutcome.Closed
                    while (!cancelled) Thread.sleep(15)
                    return StreamOutcome.Closed
                }
                onEvent(next)
            }
        }

        override fun cancel() {
            cancelled = true
        }
    }

    private val zeroBackoff = Backoff(stepsSec = listOf(0), jitter = { 0.0 })

    @Test fun routesByTopicAndSyncsMessagesWhileLocked() = runBlocking {
        val locked = AtomicBoolean(true)
        val clipQueries = AtomicInteger()
        val msgQueries = AtomicInteger()
        val status = Collections.synchronizedList(mutableListOf<ReceiveStatus>())
        val scope = CoroutineScope(Dispatchers.Default)

        val stream = Script(
            listOf(
                NtfyEvent.Open,
                NtfyEvent.Message("clip-topic", NtfyEvents.CLIPBOARD_AVAILABLE),
                NtfyEvent.Message("notify-topic", NtfyEvents.MESSAGE_AVAILABLE),
                // Wrong topic for clipboard must not trigger clipboard query
                NtfyEvent.Message("other-topic", NtfyEvents.CLIPBOARD_AVAILABLE),
            ),
            hang = true,
        )

        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { stream },
            receiveOnce = { clipQueries.incrementAndGet(); ReceiveEngine.Outcome.Empty },
            isLocked = { locked.get() },
            backoff = zeroBackoff,
            onStatus = { status += it },
            clipboardTopic = "clip-topic",
            notifyTopic = "notify-topic",
            syncMessagesOnce = { msgQueries.incrementAndGet() },
        )

        val job = scope.launch { loop.run() }
        try {
            // While locked: OPENED catch-up + MESSAGE_TRIGGER both run for messages (2 calls),
            // whereas clipboard queries remain 0 until unlock.
            withTimeout(5_000) { while (msgQueries.get() < 2) delay(10) }
            delay(150)
            assertEquals(0, clipQueries.get())
            assertEquals(2, msgQueries.get())

            // Unlock triggers both clipboard catch-up and a message catch-up.
            locked.set(false)
            loop.onUnlock()
            withTimeout(5_000) { while (clipQueries.get() < 1 || msgQueries.get() < 3) delay(10) }
            assertEquals(1, clipQueries.get())
            assertEquals(3, msgQueries.get())
        } finally {
            job.cancelAndJoin()
            scope.cancel()
        }
    }

    @Test fun messageEventsDoNotTriggerClipboardQueriesWhenUnlocked() = runBlocking {
        val clipQueries = AtomicInteger()
        val msgQueries = AtomicInteger()
        val scope = CoroutineScope(Dispatchers.Default)

        val stream = Script(
            listOf(
                NtfyEvent.Open,
                NtfyEvent.Message("notify-topic", NtfyEvents.MESSAGE_AVAILABLE),
                NtfyEvent.Message("notify-topic", NtfyEvents.MESSAGE_AVAILABLE),
            ),
            hang = true,
        )

        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { stream },
            receiveOnce = { clipQueries.incrementAndGet(); ReceiveEngine.Outcome.Empty },
            isLocked = { false },
            backoff = zeroBackoff,
            clipboardTopic = "clip-topic",
            notifyTopic = "notify-topic",
            syncMessagesOnce = { msgQueries.incrementAndGet() },
        )

        val job = scope.launch { loop.run() }
        try {
            // 1 clip query from OPENED catch-up only; message events must not trigger extra clip queries.
            withTimeout(5_000) { while (clipQueries.get() < 1 || msgQueries.get() < 2) delay(10) }
            delay(150)
            assertEquals(1, clipQueries.get())
            // Two burst message triggers coalesce into 1 (plus 1 OPENED catch-up = 2).
            assertEquals(2, msgQueries.get())
        } finally {
            job.cancelAndJoin()
            scope.cancel()
        }
    }
}

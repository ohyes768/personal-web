package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.NtfyEvent
import cn.duomi77.clipboardsync.network.NtfyStream
import cn.duomi77.clipboardsync.network.StreamOutcome
import cn.duomi77.clipboardsync.sync.AutoReceiveLoop
import cn.duomi77.clipboardsync.sync.Backoff
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean

class AutoReceiveLoopTest {
    /** A fake stream: replays [events], then either ends with [outcome] or hangs until cancelled. */
    private class Script(
        events: List<NtfyEvent>,
        private val outcome: StreamOutcome = StreamOutcome.Closed,
        private val hang: Boolean = false,
    ) : NtfyStream {
        private val queue = Collections.synchronizedList(events.toMutableList())
        @Volatile private var cancelled = false

        override fun open(onEvent: (NtfyEvent) -> Unit): StreamOutcome {
            while (true) {
                val next = synchronized(queue) { queue.removeFirstOrNull() }
                if (next == null) {
                    if (!hang) return outcome
                    while (!cancelled) Thread.sleep(20)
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

    @Test fun reconnectsAndRunsCatchUpAfterEachOpen() = runBlocking {
        val status = Collections.synchronizedList(mutableListOf<ReceiveStatus>())
        val queries = Collections.synchronizedList(mutableListOf<Boolean>())
        val scripts = ArrayDeque<List<NtfyEvent>>()
        scripts.addLast(listOf(NtfyEvent.Open, NtfyEvent.Message("cb", "clipboard_available")))
        scripts.addLast(listOf(NtfyEvent.Open, NtfyEvent.Message("cb", "clipboard_available"), NtfyEvent.Message("cb", "clipboard_available"), NtfyEvent.Keepalive))
        scripts.addLast(listOf(NtfyEvent.Open)) // stays open so the count stops growing
        val scope = CoroutineScope(Dispatchers.Default)
        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { Script(scripts.removeFirst(), hang = scripts.isEmpty()) },
            receiveOnce = { allowWrite -> queries += allowWrite; ReceiveEngine.Outcome.Empty },
            isLocked = { false },
            backoff = zeroBackoff,
            onStatus = { status += it },
        )
        val job: Job = scope.launch { loop.run() }
        withTimeout(5_000) { while (queries.size < 5) delay(10) }
        delay(100)
        job.cancelAndJoin()
        scope.cancel()
        // open→catch-up, trigger | open→catch-up, trigger (two triggers coalesce into one) | open→catch-up
        assertEquals(5, queries.size)
        assertTrue(queries.all { it })
        assertEquals(3, status.filterIsInstance<ReceiveStatus.Connected>().size)
        assertEquals(2, status.filterIsInstance<ReceiveStatus.Reconnecting>().size)
    }

    @Test fun stopsOn401WithCredentialFailure() = runBlocking {
        val status = Collections.synchronizedList(mutableListOf<ReceiveStatus>())
        val scope = CoroutineScope(Dispatchers.Default)
        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { Script(emptyList(), outcome = StreamOutcome.HttpError(401)) },
            receiveOnce = { ReceiveEngine.Outcome.Empty },
            isLocked = { false },
            backoff = zeroBackoff,
            onStatus = { status += it },
        )
        loop.run()
        assertEquals(ReceiveStatus.Failed("ntfy 凭据错误（HTTP 401）"), status.last())
        assertEquals(ReceiveStatus.Failed("ntfy 凭据错误（HTTP 401）"), loop.terminalStatus)
        scope.cancel()
    }

    @Test fun lockedScreenDefersWriteUntilUnlock() = runBlocking {
        val locked = AtomicBoolean(true)
        val queries = Collections.synchronizedList(mutableListOf<Boolean>())
        val status = Collections.synchronizedList(mutableListOf<ReceiveStatus>())
        val scope = CoroutineScope(Dispatchers.Default)
        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { Script(listOf(NtfyEvent.Open, NtfyEvent.Message("cb", "clipboard_available")), hang = true) },
            receiveOnce = { queries += it; ReceiveEngine.Outcome.Empty },
            isLocked = { locked.get() },
            backoff = zeroBackoff,
            onStatus = { status += it },
        )
        val job: Job = scope.launch { loop.run() }
        withTimeout(5_000) { while (status.none { it is ReceiveStatus.Connected }) delay(10) }
        delay(200)
        assertEquals(emptyList<Boolean>(), queries) // neither the catch-up nor the trigger queries while locked
        locked.set(false)
        loop.onUnlock()
        withTimeout(5_000) { while (queries.size < 1) delay(10) }
        assertEquals(listOf(true), queries) // one write-enabled query after unlock
        job.cancelAndJoin()
        scope.cancel()
    }

    @Test fun unlockWhileReconnectingStillQueriesOnce() = runBlocking {
        val queries = Collections.synchronizedList(mutableListOf<Boolean>())
        val scripts = ArrayDeque<Boolean>() // hang flags
        scripts.addLast(false) // first stream ends immediately → reconnect delay
        scripts.addLast(true)
        val scope = CoroutineScope(Dispatchers.Default)
        val loop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { Script(listOf(NtfyEvent.Open), hang = scripts.removeFirst()) },
            receiveOnce = { queries += it; ReceiveEngine.Outcome.Empty },
            isLocked = { false },
            backoff = Backoff(stepsSec = listOf(60), jitter = { 0.0 }), // long reconnect delay
        )
        val job: Job = scope.launch { loop.run() }
        withTimeout(5_000) { while (queries.size < 1) delay(10) } // first catch-up
        Thread.sleep(100) // stream has ended; loop is inside the 60 s reconnect delay
        loop.onUnlock()
        withTimeout(5_000) { while (queries.size < 2) delay(10) }
        delay(100)
        // 1: catch-up on first open · 2: the unlock trigger answered during the back-off · 3: catch-up on reconnect
        assertEquals(3, queries.size)
        job.cancelAndJoin()
        scope.cancel()
    }

    @Test fun stalledReaderCannotBlockOrPoisonReplacement() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        val started = java.util.concurrent.atomic.AtomicInteger()
        val queries = java.util.concurrent.atomic.AtomicInteger()
        val scope = CoroutineScope(Dispatchers.Default)
        val stale = object : NtfyStream {
            override fun cancel() = Unit
            override fun open(onEvent: (NtfyEvent) -> Unit): StreamOutcome {
                onEvent(NtfyEvent.Open)
                release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                onEvent(NtfyEvent.Open)
                onEvent(NtfyEvent.Message("cb", "clipboard_available"))
                return StreamOutcome.HttpError(401)
            }
        }
        val loop = AutoReceiveLoop(
            scope, { if (started.incrementAndGet() == 1) stale else Script(listOf(NtfyEvent.Open), hang = true) },
            { queries.incrementAndGet(); ReceiveEngine.Outcome.Empty }, { false }, joinTimeoutMs = 40,
        )
        val job = scope.launch { loop.run() }
        try {
            withTimeout(2000) { while (queries.get() < 1) delay(10) }
            loop.onNetworkChanged()
            withTimeout(2000) { while (queries.get() < 2) delay(10) }
            release.countDown()
            delay(100)
            loop.onUnlock()
            withTimeout(2000) { while (queries.get() < 3) delay(10) }
            assertEquals(3, queries.get())
            assertEquals(2, started.get())
            assertTrue(job.isActive)
        } finally {
            release.countDown()
            scope.cancel()
        }
    }

    @Test fun heartbeatTimeoutReconnects() = runBlocking {
        val attempts = java.util.concurrent.atomic.AtomicInteger()
        val scope = CoroutineScope(Dispatchers.Default)
        val loop = AutoReceiveLoop(
            scope, { attempts.incrementAndGet(); Script(emptyList(), hang = true) },
            { ReceiveEngine.Outcome.Empty }, { false }, heartbeatTimeoutMs = 80, backoff = zeroBackoff,
        )
        val job = scope.launch { loop.run() }
        try {
            withTimeout(2000) { while (attempts.get() < 2) delay(10) }
            assertTrue(job.isActive)
        } finally {
            scope.cancel()
        }
    }
}

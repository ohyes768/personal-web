package cn.duomi77.clipboardsync.sync

import cn.duomi77.clipboardsync.network.NtfyEvent
import cn.duomi77.clipboardsync.network.NtfyEvents
import cn.duomi77.clipboardsync.network.NtfyStream
import cn.duomi77.clipboardsync.network.StreamOutcome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean

sealed interface ReceiveStatus {
    data object Stopped : ReceiveStatus
    data object Connecting : ReceiveStatus
    data class Connected(val since: Long) : ReceiveStatus
    data class Reconnecting(val attempt: Int, val delayMs: Long) : ReceiveStatus
    data class Failed(val reason: String) : ReceiveStatus
}

/**
 * Pure subscription state machine over a single persistent ntfy stream:
 * - Clipboard topic (`clipboard_available`): never writes while locked; unlock triggers catch-up.
 * - Message topic (`message_available`): syncs immediately even while screen is locked/off so
 *   high-priority notifications can vibrate and wake the screen promptly.
 * Runs until the scope is cancelled or a fatal credential/TLS error occurs.
 */
class AutoReceiveLoop(
    private val scope: CoroutineScope,
    private val streamFactory: () -> NtfyStream,
    private val receiveOnce: suspend (allowWrite: Boolean) -> ReceiveEngine.Outcome,
    private val isLocked: () -> Boolean,
    private val now: () -> Long = System::currentTimeMillis,
    private val backoff: Backoff = Backoff(),
    private val heartbeatTimeoutMs: Long = 90_000,
    private val joinTimeoutMs: Long = 2_000,
    private val onStatus: (ReceiveStatus) -> Unit = {},
    private val onDiag: (String) -> Unit = {},
    private val clipboardTopic: String = "",
    private val notifyTopic: String = "",
    private val syncMessagesOnce: (suspend () -> Unit)? = null,
) {
    private enum class Kind { OPENED, TRIGGER, MESSAGE_TRIGGER, HEARTBEAT, ENDED, UNLOCK, NETWORK }
    // Generation zero is reserved for events independent of the stream.
    private data class Signal(val kind: Kind, val generation: Long = 0, val outcome: StreamOutcome? = null)
    private val signals = Channel<Signal>(Channel.UNLIMITED)

    @Volatile var terminalStatus: ReceiveStatus? = null
        private set

    fun onUnlock() { signals.trySend(Signal(Kind.UNLOCK)) }
    fun onNetworkChanged() { signals.trySend(Signal(Kind.NETWORK)) }

    private suspend fun nextSignal(generation: Long): Signal {
        while (true) {
            val signal = signals.receive()
            if (signal.generation == 0L || signal.generation == generation) return signal
        }
    }

    suspend fun run() {
        var generation = 0L
        while (currentCoroutineContext().isActive) {
            onStatus(ReceiveStatus.Connecting)
            val id = ++generation
            val pending = AtomicBoolean()
            val messagePending = AtomicBoolean()
            val stream = streamFactory()
            val reader: Job = scope.launch(Dispatchers.IO) {
                val result = stream.open { event ->
                    when (event) {
                        NtfyEvent.Open -> signals.trySend(Signal(Kind.OPENED, id))
                        NtfyEvent.Keepalive -> signals.trySend(Signal(Kind.HEARTBEAT, id))
                        is NtfyEvent.Message -> dispatchStreamMessage(event, id, pending, messagePending)
                        NtfyEvent.Other -> Unit
                    }
                }
                signals.trySend(Signal(Kind.ENDED, id, result))
            }
            val end = try {
                readLoop(id, pending, messagePending)
            } finally {
                stream.cancel()
                reader.cancel()
            }
            if (withTimeoutOrNull(joinTimeoutMs) { reader.join() } == null) onDiag("reader #$id still closing")
            if (end.kind == Kind.NETWORK) continue
            when (val result = end.outcome ?: StreamOutcome.Closed) {
                is StreamOutcome.HttpError -> if (result.status == 401 || result.status == 403) {
                    return finish(ReceiveStatus.Failed("ntfy 凭据错误（HTTP ${result.status}）"))
                }
                StreamOutcome.TlsError -> return finish(ReceiveStatus.Failed("ntfy 证书校验失败"))
                StreamOutcome.Closed -> Unit
            }
            if (!scope.isActive) break
            val (attempt, delayMs) = backoff.next()
            onDiag("reconnect #$attempt in ${delayMs}ms")
            onStatus(ReceiveStatus.Reconnecting(attempt, delayMs))
            val wake = withTimeoutOrNull(delayMs) { nextSignal(0) }
            if (wake?.kind == Kind.UNLOCK) {
                if (!isLocked()) query()
                queryMessages()
            }
        }
    }

    private fun dispatchStreamMessage(
        event: NtfyEvent.Message,
        generation: Long,
        clipboardPending: AtomicBoolean,
        messagePending: AtomicBoolean,
    ) {
        val isClipboardEvent = event.message == NtfyEvents.CLIPBOARD_AVAILABLE &&
            (clipboardTopic.isEmpty() || event.topic == clipboardTopic)
        if (isClipboardEvent && clipboardPending.compareAndSet(false, true)) {
            signals.trySend(Signal(Kind.TRIGGER, generation))
            return
        }
        val isMessageEvent = syncMessagesOnce != null && (
            (notifyTopic.isNotEmpty() && event.topic == notifyTopic) ||
                (notifyTopic.isEmpty() && event.message == NtfyEvents.MESSAGE_AVAILABLE)
            )
        if (isMessageEvent && messagePending.compareAndSet(false, true)) {
            signals.trySend(Signal(Kind.MESSAGE_TRIGGER, generation))
        }
    }

    private suspend fun readLoop(
        id: Long,
        pending: AtomicBoolean,
        messagePending: AtomicBoolean,
    ): Signal {
        while (true) {
            val signal = withTimeoutOrNull(heartbeatTimeoutMs) { nextSignal(id) }
            if (signal == null) {
                onDiag("heartbeat timeout, dropping stream")
                return Signal(Kind.ENDED, id)
            }
            when (signal.kind) {
                Kind.OPENED -> {
                    backoff.reset()
                    onStatus(ReceiveStatus.Connected(now()))
                    if (!isLocked()) query()
                    queryMessages()
                }
                Kind.TRIGGER -> {
                    pending.set(false)
                    if (!isLocked()) query()
                }
                Kind.MESSAGE_TRIGGER -> {
                    messagePending.set(false)
                    queryMessages()
                }
                Kind.UNLOCK -> {
                    if (!isLocked()) query()
                    queryMessages()
                }
                Kind.HEARTBEAT -> Unit
                Kind.ENDED, Kind.NETWORK -> return signal
            }
        }
    }

    private suspend fun query() {
        val started = now()
        val result = withContext(Dispatchers.IO) { receiveOnce(!isLocked()) }
        onDiag("query -> ${result::class.simpleName} (${now() - started} ms)")
    }

    private suspend fun queryMessages() {
        val sync = syncMessagesOnce ?: return
        val started = now()
        withContext(Dispatchers.IO) { sync() }
        onDiag("msg-query (${now() - started} ms)")
    }

    private fun finish(status: ReceiveStatus) {
        terminalStatus = status
        onStatus(status)
    }
}

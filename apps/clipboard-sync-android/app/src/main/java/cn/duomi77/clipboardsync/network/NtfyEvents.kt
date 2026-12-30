package cn.duomi77.clipboardsync.network

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** One parsed line of the ntfy `/{topic}/json` stream. */
sealed interface NtfyEvent {
    data object Open : NtfyEvent
    data object Keepalive : NtfyEvent

    /** A published message; [message] is the ntfy message body (we only ever expect `clipboard_available`). */
    data class Message(val topic: String, val message: String) : NtfyEvent
    data object Other : NtfyEvent
}

object NtfyEvents {
    const val CLIPBOARD_AVAILABLE = "clipboard_available"
    const val MESSAGE_AVAILABLE = "message_available"
    private val json = Json { ignoreUnknownKeys = true }

    fun parse(line: String): NtfyEvent? {
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return null
        val obj = runCatching { json.parseToJsonElement(trimmed).jsonObject }.getOrNull() ?: return NtfyEvent.Other
        return when (obj["event"]?.jsonPrimitive?.content) {
            "open" -> NtfyEvent.Open
            "keepalive" -> NtfyEvent.Keepalive
            "message" -> NtfyEvent.Message(
                topic = obj["topic"]?.jsonPrimitive?.content.orEmpty(),
                message = obj["message"]?.jsonPrimitive?.content.orEmpty(),
            )
            else -> NtfyEvent.Other
        }
    }
}

/** Result of a subscription attempt once the stream has ended. */
sealed interface StreamOutcome {
    /** EOF or I/O error (including cancellation): reconnect with backoff. */
    data object Closed : StreamOutcome

    /** Non-2xx response. 401/403 are fatal (credentials); others reconnect. */
    data class HttpError(val status: Int) : StreamOutcome
    data object TlsError : StreamOutcome
}

package cn.duomi77.clipboardsync.sync

import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ClipboardSender
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import java.io.IOException
import java.util.UUID

/** Result of one NFC-triggered send. Never contains the text. */
sealed interface SendOutcome {
    data class Sent(val httpStatus: Int, val id: String, val attempts: Int) : SendOutcome
    data class Failed(val label: String, val attempts: Int) : SendOutcome
    data object Cancelled : SendOutcome
}

/**
 * Sends one clipboard snapshot with a fresh request_id, retrying per [RetryPolicy].
 * Cancellation (a new trigger, or the user leaving) stops further retries.
 */
class SendJob(
    private val policy: RetryPolicy = RetryPolicy(),
    private val now: () -> Long = System::currentTimeMillis,
) {
    suspend fun run(
        text: String,
        sender: ClipboardSender,
        requestId: String = UUID.randomUUID().toString(),
        onRetry: (attempt: Int, delayMs: Long) -> Unit = { _, _ -> },
    ): SendOutcome {
        val started = now()
        var attempt = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val result = runCatching { sender.send(text, requestId) }.getOrElse { ApiResult.NetworkFailure(it as? IOException ?: IOException(it)) }
            when (result) {
                is ApiResult.Success -> return SendOutcome.Sent(result.httpStatus, result.data.id, attempt + 1)
                is ApiResult.Failure, is ApiResult.NetworkFailure -> {
                    val delayMs = policy.nextDelayMs(
                        result as? ApiResult.Failure,
                        result is ApiResult.NetworkFailure,
                        now() - started,
                        attempt,
                    ) ?: return SendOutcome.Failed(failureLabel(result), attempt + 1)
                    attempt++
                    onRetry(attempt, delayMs)
                    delay(delayMs)
                }
            }
        }
    }

    private fun failureLabel(result: ApiResult<*>): String = when (result) {
        is ApiResult.Failure -> result.error.label
        else -> "网络错误"
    }
}

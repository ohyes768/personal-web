package cn.duomi77.clipboardsync.sync

import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ErrorKind

/**
 * Retry schedule for a single send: the same snapshot and request_id may be re-sent only for
 * transport / server failures, only inside a fixed time budget, with capped backoff.
 */
class RetryPolicy(
    private val budgetMs: Long = BUDGET_MS,
    private val backoffMs: List<Long> = BACKOFF_MS,
) {
    /** Delay before the next attempt, or null when the result is final. [elapsedMs] is time since the first attempt. */
    fun nextDelayMs(result: ApiResult.Failure?, network: Boolean, elapsedMs: Long, attempt: Int): Long? {
        val kind = if (network) ErrorKind.NETWORK else result?.error?.kind ?: return null
        val retryable = kind == ErrorKind.NETWORK || kind == ErrorKind.SERVER || kind == ErrorKind.RATE_LIMITED
        if (!retryable || attempt >= backoffMs.size) return null
        val base = backoffMs[attempt]
        val delay = if (kind == ErrorKind.RATE_LIMITED) maxOf(base, (result!!.error.retryAfterSec ?: 0) * 1000) else base
        return if (elapsedMs + delay > budgetMs) null else delay
    }

    companion object {
        const val BUDGET_MS = 30_000L
        val BACKOFF_MS = listOf(1_000L, 2_000L, 4_000L, 8_000L)
    }
}

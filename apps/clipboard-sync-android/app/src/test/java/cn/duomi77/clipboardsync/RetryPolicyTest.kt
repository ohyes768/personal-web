package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ErrorKind
import cn.duomi77.clipboardsync.network.ServerException
import cn.duomi77.clipboardsync.sync.RetryPolicy
import cn.duomi77.clipboardsync.sync.SendJob
import cn.duomi77.clipboardsync.sync.SendOutcome
import cn.duomi77.clipboardsync.sync.TriggerMerger
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import kotlin.time.Duration.Companion.minutes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class RetryPolicyTest {
    private val policy = RetryPolicy()

    private fun failure(kind: ErrorKind, retryAfter: Long? = null): ApiResult.Failure {
        val status = when (kind) {
            ErrorKind.VALIDATION -> 400
            ErrorKind.CREDENTIALS -> 401
            ErrorKind.RATE_LIMITED -> 429
            ErrorKind.SERVER -> 503
            else -> 302
        }
        return ApiResult.Failure(ServerException(status, "x", retryAfter))
    }

    @Test fun retriesTransportAndServerErrorsOnly() {
        assertEquals(1_000L, policy.nextDelayMs(null, network = true, elapsedMs = 0, attempt = 0))
        assertEquals(1_000L, policy.nextDelayMs(failure(ErrorKind.SERVER), false, 0, 0))
        assertEquals(null, policy.nextDelayMs(failure(ErrorKind.VALIDATION), false, 0, 0))
        assertEquals(null, policy.nextDelayMs(failure(ErrorKind.CREDENTIALS), false, 0, 0))
        assertEquals(null, policy.nextDelayMs(failure(ErrorKind.PROTOCOL), false, 0, 0))
    }

    @Test fun honoursRetryAfterAndBudget() {
        assertEquals(7_000L, policy.nextDelayMs(failure(ErrorKind.RATE_LIMITED, 7), false, 0, 0))
        assertEquals(null, policy.nextDelayMs(failure(ErrorKind.RATE_LIMITED, 45), false, 0, 0))
        assertEquals(null, policy.nextDelayMs(null, true, elapsedMs = 29_500, attempt = 0))
        assertEquals(null, policy.nextDelayMs(null, true, elapsedMs = 0, attempt = 4))
    }

    @Test fun backoffSequenceStaysInsideBudget() {
        val delays = mutableListOf<Long>()
        var elapsed = 0L
        for (attempt in 0 until 10) {
            val d = policy.nextDelayMs(null, true, elapsed, attempt) ?: break
            delays += d
            elapsed += d
        }
        assertTrue(delays == listOf(1_000L, 2_000L, 4_000L, 8_000L))
        assertTrue(elapsed <= RetryPolicy.BUDGET_MS)
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class SendJobTest {
    private class FakeSender(vararg results: Any) : cn.duomi77.clipboardsync.network.ClipboardSender {
        val queue = ArrayDeque<Any>(results.toList())
        val seenIds = mutableListOf<String>()
        override fun send(text: String, requestId: String): ApiResult<cn.duomi77.clipboardsync.network.MessageResponse> {
            seenIds += requestId
            return when (val r = queue.removeFirst()) {
                is ApiResult.Failure -> r
                is IOException -> ApiResult.NetworkFailure(r)
                else -> ApiResult.Success(
                    cn.duomi77.clipboardsync.network.MessageResponse(id = "a".repeat(32), created_at = "", expires_at = ""),
                    r as Int,
                )
            }
        }
    }

    @Test fun retriesWithSameRequestIdThenSucceeds() = runTest(timeout = 1.minutes) {
        val sender = FakeSender(IOException("timeout"), ApiResult.Failure(ServerException(503, null, null)), 201)
        val retries = mutableListOf<Int>()
        val outcome = SendJob(now = { testScheduler.currentTime })
            .run("t", sender, requestId = "req-1", onRetry = { a, _ -> retries += a })
        assertEquals(SendOutcome.Sent(201, "a".repeat(32), 3), outcome)
        assertEquals(listOf("req-1", "req-1", "req-1"), sender.seenIds)
        assertEquals(listOf(1, 2), retries)
        assertEquals(3_000L, testScheduler.currentTime)
    }

    @Test fun doesNotRetryClientErrors() = runTest {
        val sender = FakeSender(ApiResult.Failure(ServerException(401, null, null)))
        val outcome = SendJob().run("t", sender)
        assertEquals(SendOutcome.Failed("凭据错误 HTTP 401", 1), outcome)
    }

    @Test fun givesUpAfterBudget() = runTest(timeout = 1.minutes) {
        val sender = FakeSender(IOException("x"), IOException("x"), IOException("x"), IOException("x"), IOException("x"), IOException("x"))
        val outcome = SendJob(now = { testScheduler.currentTime }).run("t", sender)
        assertTrue(outcome is SendOutcome.Failed)
        assertEquals(5, (outcome as SendOutcome.Failed).attempts)
        assertEquals(15_000L, testScheduler.currentTime)
    }

    @Test fun cancellationStopsRetries() = runTest {
        val sender = FakeSender(IOException("x"), 201)
        val job = async { SendJob(now = { testScheduler.currentTime }).run("t", sender) }
        testScheduler.runCurrent()
        job.cancelAndJoin()
        assertEquals(1, sender.seenIds.size)
    }
}

class TriggerMergerTest {
    @Test fun swallowsRepeatsInsideWindow() {
        var t = 0L
        val merger = TriggerMerger(now = { t })
        assertTrue(merger.accept())
        t = 2_999; assertFalse(merger.accept())
        t = 3_000; assertTrue(merger.accept())
        t = 5_900; assertFalse(merger.accept())
    }
}

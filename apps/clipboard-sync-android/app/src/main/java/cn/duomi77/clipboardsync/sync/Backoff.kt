package cn.duomi77.clipboardsync.sync

import kotlin.random.Random

/** 1, 2, 4, 8, 16, 30, 60 s with 0–20% jitter; [reset] on every successful connect. */
class Backoff(
    private val stepsSec: List<Long> = DEFAULT_STEPS,
    private val jitter: () -> Double = { Random.nextDouble(0.0, 0.2) },
) {
    private var attempt = 0

    val attemptNumber: Int get() = attempt

    fun reset() {
        attempt = 0
    }

    /** Delay before the next reconnect and the attempt number that reconnect will be. */
    fun next(): Pair<Int, Long> {
        val step = stepsSec[attempt.coerceAtMost(stepsSec.size - 1)]
        val delayMs = (step * 1000 * (1.0 + jitter())).toLong()
        val number = attempt + 1
        attempt = (attempt + 1).coerceAtMost(stepsSec.size - 1)
        return number to delayMs
    }

    companion object {
        val DEFAULT_STEPS: List<Long> = listOf(1, 2, 4, 8, 16, 30, 60)
    }
}

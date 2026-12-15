package cn.duomi77.clipboardsync.sync

/** Collapses repeated NFC launches that arrive within [windowMs] into one send. */
class TriggerMerger(private val windowMs: Long = WINDOW_MS, private val now: () -> Long = System::currentTimeMillis) {
    private var lastAccepted = Long.MIN_VALUE

    /** True when this trigger starts a send; false when it is swallowed as a repeat. */
    @Synchronized
    fun accept(): Boolean {
        val t = now()
        if (lastAccepted != Long.MIN_VALUE && t - lastAccepted < windowMs) return false
        lastAccepted = t
        return true
    }

    companion object {
        // Spec suggested 1.5s; on the real device a physical re-touch re-dispatches within ~2s, so widen to 3s.
        const val WINDOW_MS = 3_000L
    }
}

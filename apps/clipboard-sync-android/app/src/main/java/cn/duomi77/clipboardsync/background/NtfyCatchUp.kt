package cn.duomi77.clipboardsync.background

import android.app.Notification
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.channels.Channel

internal inline fun isNtfyMessage(packageName: String, flags: () -> Int): Boolean {
    val ignored = Notification.FLAG_ONGOING_EVENT or Notification.FLAG_FOREGROUND_SERVICE or
        Notification.FLAG_GROUP_SUMMARY
    return packageName == "io.heckel.ntfy" && flags() and ignored == 0
}

internal class NtfyCatchUp(
    private val enabled: () -> Boolean,
    private val locked: () -> Boolean,
    private val receive: (canWrite: () -> Boolean) -> Unit,
) {
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val pending = AtomicBoolean()

    fun trigger() {
        pending.set(true)
        wake.trySend(Unit)
    }

    fun onUnlock() {
        // Unlock can race a request that has not yet marked itself deferred.
        wake.trySend(Unit)
    }

    suspend fun run() {
        for (signal in wake) {
            if (!pending.getAndSet(false) || !enabled()) continue
            if (locked()) {
                pending.set(true)
                continue
            }
            receive {
                val allowed = enabled()
                val defer = allowed && locked()
                if (defer) pending.set(true)
                allowed && !defer
            }
        }
    }
}

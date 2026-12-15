package cn.duomi77.clipboardsync.clipboard

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Mutual exclusion between NFC reads and incoming-message writes so a message that just
 * arrived is never read back and echoed to the PC. App-wide single instance.
 */
class ClipboardGate {
    private val mutex = Mutex()

    suspend fun <T> withRead(block: () -> T): T = mutex.withLock { block() }
    suspend fun <T> withWrite(block: () -> T): T = mutex.withLock { block() }
}

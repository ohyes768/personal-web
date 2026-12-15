package cn.duomi77.clipboardsync.diag

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.time.Instant

data class DiagEntry(val at: Instant, val stage: String, val detail: String)

/**
 * In-memory ring buffer of diagnostic events. Never contains clipboard text, tokens or
 * Authorization headers: callers pass status codes, error codes, phases and timings only.
 */
object DiagLog {
    const val CAPACITY = 100

    private val _entries = MutableStateFlow<List<DiagEntry>>(emptyList())
    val entries: StateFlow<List<DiagEntry>> = _entries.asStateFlow()

    /** Newest entry first. */
    fun log(stage: String, detail: String) {
        _entries.update { list -> (list + DiagEntry(Instant.now(), stage, detail)).takeLast(CAPACITY).reversed() }
    }

    fun clear() {
        _entries.value = emptyList()
    }
}

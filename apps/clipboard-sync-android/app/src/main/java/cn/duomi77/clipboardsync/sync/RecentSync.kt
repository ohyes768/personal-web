package cn.duomi77.clipboardsync.sync

import cn.duomi77.clipboardsync.diag.DiagLog
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable

enum class SyncDirection { TO_PHONE, TO_PC }

enum class SyncStatus(val label: String) {
    PENDING_UNLOCK("待解锁"),
    WRITTEN("已写入剪贴板"),
    WRITTEN_UNACKED("已写入剪贴板，回执未确认"),
    UPLOADED("已上传"),
    UPLOAD_FAILED("上传失败"),
}

/** Persisted row. Never holds clipboard text; [reason] is a fixed error label only. */
@Serializable
data class RecentSyncRecord(
    val key: String,
    val direction: SyncDirection,
    val status: SyncStatus,
    val atMillis: Long,
    val seq: Long,
    val hasPreview: Boolean,
    val reason: String? = null,
)

/** Entry point for send/receive paths. Implementations never throw to the caller. */
interface RecentSyncRecorder {
    fun receivePending(messageId: String)
    fun receiveWritten(messageId: String, text: String, acked: Boolean)
    fun receiveAcked(messageId: String)
    fun sendUploaded(serverId: String, text: String)
    fun sendFailed(requestId: String, reason: String)

    object Noop : RecentSyncRecorder {
        override fun receivePending(messageId: String) = Unit
        override fun receiveWritten(messageId: String, text: String, acked: Boolean) = Unit
        override fun receiveAcked(messageId: String) = Unit
        override fun sendUploaded(serverId: String, text: String) = Unit
        override fun sendFailed(requestId: String, reason: String) = Unit
    }
}

interface RecentSyncStore {
    fun load(): List<RecentSyncRecord>
    fun save(records: List<RecentSyncRecord>)
}

/**
 * Last [capacity] syncs, newest first. Previews live only in process memory and are dropped with
 * their row; the store only ever sees [RecentSyncRecord] fields.
 */
class RecentSync(
    private val store: RecentSyncStore,
    private val now: () -> Long = System::currentTimeMillis,
    private val capacity: Int = 5,
) : RecentSyncRecorder {
    private val lock = Any()
    private val previews = HashMap<String, String>()
    private val _records: MutableStateFlow<List<RecentSyncRecord>>
    val records: StateFlow<List<RecentSyncRecord>>
    private var nextSeq: Long

    init {
        val loaded = runCatching { store.load() }
            .onFailure { DiagLog.log(STAGE, "load failed") }
            .getOrDefault(emptyList())
            .sortedByDescending { it.seq }
            .take(capacity)
        _records = MutableStateFlow(loaded)
        records = _records.asStateFlow()
        nextSeq = (loaded.maxOfOrNull { it.seq } ?: 0L) + 1
    }

    fun preview(key: String): String? = synchronized(lock) { previews[key] }

    fun clear() = synchronized(lock) {
        previews.clear()
        commit(emptyList())
    }

    override fun receivePending(messageId: String) = guarded {
        val key = inKey(messageId)
        if (find(key) == null) add(RecentSyncRecord(key, SyncDirection.TO_PHONE, SyncStatus.PENDING_UNLOCK, now(), 0, hasPreview = false))
    }

    override fun receiveWritten(messageId: String, text: String, acked: Boolean) = guarded {
        val key = inKey(messageId)
        val status = if (acked) SyncStatus.WRITTEN else SyncStatus.WRITTEN_UNACKED
        val existing = find(key)
        if (existing == null) {
            add(RecentSyncRecord(key, SyncDirection.TO_PHONE, status, now(), 0, hasPreview = true), previewOf(text))
        } else {
            previews[key] = previewOf(text)
            replace(existing.copy(status = status, atMillis = now(), hasPreview = true))
        }
    }

    override fun receiveAcked(messageId: String) = guarded {
        val existing = find(inKey(messageId)) ?: return@guarded
        if (existing.status == SyncStatus.WRITTEN_UNACKED) replace(existing.copy(status = SyncStatus.WRITTEN, atMillis = now()))
    }

    override fun sendUploaded(serverId: String, text: String) = guarded {
        val key = outKey(serverId)
        if (find(key) == null) add(RecentSyncRecord(key, SyncDirection.TO_PC, SyncStatus.UPLOADED, now(), 0, hasPreview = true), previewOf(text))
    }

    override fun sendFailed(requestId: String, reason: String) = guarded {
        val key = outKey(requestId)
        if (find(key) == null) add(RecentSyncRecord(key, SyncDirection.TO_PC, SyncStatus.UPLOAD_FAILED, now(), 0, hasPreview = false, reason = reason))
    }

    private inline fun guarded(block: () -> Unit) {
        runCatching { synchronized(lock) { block() } }.onFailure { DiagLog.log(STAGE, "record failed") }
    }

    private fun find(key: String) = _records.value.firstOrNull { it.key == key }

    private fun add(record: RecentSyncRecord, preview: String? = null) {
        val row = record.copy(seq = nextSeq++)
        if (preview != null) previews[row.key] = preview
        val all = listOf(row) + _records.value
        all.drop(capacity).forEach { previews.remove(it.key) }
        commit(all.take(capacity))
    }

    private fun replace(record: RecentSyncRecord) {
        commit(_records.value.map { if (it.key == record.key) record else it })
    }

    private fun commit(list: List<RecentSyncRecord>) {
        _records.value = list
        runCatching { store.save(list) }.onFailure { DiagLog.log(STAGE, "save failed") }
    }

    private companion object {
        const val STAGE = "recent_sync"
        fun inKey(id: String) = "in:$id"
        fun outKey(id: String) = "out:$id"
    }
}

/** First [PREVIEW_CODE_POINTS] code points; never splits a surrogate pair. */
internal fun previewOf(text: String): String {
    val count = text.codePointCount(0, text.length)
    if (count <= PREVIEW_CODE_POINTS) return text
    return text.substring(0, text.offsetByCodePoints(0, PREVIEW_CODE_POINTS))
}

private const val PREVIEW_CODE_POINTS = 40

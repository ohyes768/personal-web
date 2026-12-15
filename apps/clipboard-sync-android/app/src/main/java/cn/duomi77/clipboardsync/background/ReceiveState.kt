package cn.duomi77.clipboardsync.background

import android.content.Context
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Process-wide receive status the UI observes while the foreground service owns the loop. */
object ReceiveState {
    private val _status = MutableStateFlow<ReceiveStatus>(ReceiveStatus.Stopped)
    val status: StateFlow<ReceiveStatus> = _status.asStateFlow()

    fun set(status: ReceiveStatus) {
        _status.value = status
    }
}

/** Small non-secret store: the auto-receive switch and the last message id written to the clipboard. */
class ReceiveStateStore(context: Context) {
    private val prefs = context.getSharedPreferences("receive_state", Context.MODE_PRIVATE)

    var autoReceive: Boolean
        get() = prefs.getBoolean(KEY_AUTO, false)
        set(value) = prefs.edit().putBoolean(KEY_AUTO, value).apply()

    var lastWrittenId: String?
        get() = prefs.getString(KEY_LAST, null)
        set(value) = prefs.edit().putString(KEY_LAST, value).apply()

    private companion object {
        const val KEY_AUTO = "auto_receive"
        const val KEY_LAST = "last_written_id"
    }
}

internal fun shouldResume(enabled: Boolean, status: ReceiveStatus): Boolean =
    enabled && status == ReceiveStatus.Stopped

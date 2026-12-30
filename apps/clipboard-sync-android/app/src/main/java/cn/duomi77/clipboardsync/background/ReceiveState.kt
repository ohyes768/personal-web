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

/** Small non-secret store: background service switch, clipboard write switch, cursor and last clipboard id. */
class ReceiveStateStore(context: Context) {
    private val prefs = context.getSharedPreferences("receive_state", Context.MODE_PRIVATE)

    var autoReceive: Boolean
        get() = prefs.getBoolean(KEY_AUTO, false)
        set(value) = prefs.edit().putBoolean(KEY_AUTO, value).apply()

    /** Independent switch for writing incoming clipboard items. Turning off does not block messages. */
    var clipboardAutoWrite: Boolean
        get() = prefs.getBoolean(KEY_CLIPBOARD_AUTO_WRITE, true)
        set(value) = prefs.edit().putBoolean(KEY_CLIPBOARD_AUTO_WRITE, value).apply()

    var lastWrittenId: String?
        get() = prefs.getString(KEY_LAST, null)
        set(value) = prefs.edit().putString(KEY_LAST, value).apply()

    var lastMessageCursor: String?
        get() = prefs.getString(KEY_MESSAGE_CURSOR, null)
        set(value) = prefs.edit().putString(KEY_MESSAGE_CURSOR, value).apply()

    private companion object {
        const val KEY_AUTO = "auto_receive"
        const val KEY_CLIPBOARD_AUTO_WRITE = "clipboard_auto_write"
        const val KEY_LAST = "last_written_id"
        const val KEY_MESSAGE_CURSOR = "last_message_cursor"
    }
}

internal fun shouldResume(enabled: Boolean, status: ReceiveStatus): Boolean =
    enabled && status == ReceiveStatus.Stopped

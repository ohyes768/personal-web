package cn.duomi77.clipboardsync.background

import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.messages.MessageSyncEngine
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class NtfyNotificationListener : NotificationListenerService() {
    private val state by lazy { ReceiveStateStore(this) }
    private val power by lazy { getSystemService(PowerManager::class.java) }
    private val keyguard by lazy { getSystemService(KeyguardManager::class.java) }
    private var worker: CoroutineScope? = null
    private var queue: NtfyCatchUp? = null
    private var messageWake: Channel<Unit>? = null
    private val unlock = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_USER_PRESENT) {
                queue?.onUnlock()
                if (state.autoReceive) messageWake?.trySend(Unit)
            }
        }
    }

    override fun onListenerConnected() {
        if (worker != null) return
        val scope = CoroutineScope(Dispatchers.IO)
        val catchUp = NtfyCatchUp(
            enabled = { scope.isActive && state.autoReceive && state.clipboardAutoWrite && hasAccess(this) },
            locked = { !power.isInteractive || keyguard.isKeyguardLocked },
            receive = ::receive,
        )
        val msgChannel = Channel<Unit>(Channel.CONFLATED)
        worker = scope
        queue = catchUp
        messageWake = msgChannel
        registerReceiver(unlock, IntentFilter(Intent.ACTION_USER_PRESENT), RECEIVER_NOT_EXPORTED)
        bound.value = true
        scope.launch { catchUp.run() }
        scope.launch {
            for (signal in msgChannel) {
                if (!scope.isActive || !state.autoReceive || !hasAccess(this@NtfyNotificationListener)) continue
                receiveMessages()
            }
        }
        catchUp.trigger()
        if (state.autoReceive) msgChannel.trySend(Unit)
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        if (!isNtfyMessage(sbn.packageName) { sbn.notification.flags }) return
        if (state.autoReceive) {
            queue?.trigger()
            messageWake?.trySend(Unit)
        }
    }

    private fun receiveMessages() {
        val settings = Graph.settings()
        if (!settings.hasNotifyTopic) return
        when (val outcome = Graph.syncMessagesOnce(settings)) {
            is MessageSyncEngine.Outcome.Synced ->
                if (outcome.inserted > 0) DiagLog.log(STAGE, "msg inserted=${outcome.inserted}")
            is MessageSyncEngine.Outcome.Failed ->
                DiagLog.log(STAGE, "msg ${outcome.label}")
            null -> Unit
        }
    }

    private fun receive(canWrite: () -> Boolean) {
        val settings = Graph.settings()
        val api = Graph.api(settings)
        if (api == null || settings.ntfyUrl.isBlank() || settings.ntfyTopic.isBlank() || settings.ntfyToken.isBlank()) {
            DiagLog.log(STAGE, "not configured")
            return
        }
        val engine = ReceiveEngine(api, Graph.clipboard, { state.lastWrittenId },
            { state.lastWrittenId = it }, recorder = Graph.recentSync)
        val result = try {
            when (val outcome = engine.receiveOnce(canWrite)) {
                ReceiveEngine.Outcome.Empty -> "empty"
                is ReceiveEngine.Outcome.Deferred -> "deferred"
                is ReceiveEngine.Outcome.Written -> if (outcome.acked) "written" else "written, ACK failed"
                is ReceiveEngine.Outcome.AlreadyWritten -> if (outcome.acked) "duplicate" else "duplicate, ACK failed"
                is ReceiveEngine.Outcome.Rejected -> "rejected"
                is ReceiveEngine.Outcome.Failed -> "failed"
            }
        } catch (e: SecurityException) {
            "access denied"
        }
        DiagLog.log(STAGE, result)
    }

    override fun onListenerDisconnected() = disconnect()

    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }

    private fun disconnect() {
        val scope = worker ?: return
        scope.cancel()
        messageWake?.close()
        messageWake = null
        worker = null
        queue = null
        bound.value = false
        unregisterReceiver(unlock)
    }

    companion object {
        private const val STAGE = "ntfy-listener"
        private val bound = MutableStateFlow(false)
        val connected = bound.asStateFlow()

        fun hasAccess(context: Context): Boolean =
            context.getSystemService(NotificationManager::class.java)
                .isNotificationListenerAccessGranted(ComponentName(context, NtfyNotificationListener::class.java))
    }
}

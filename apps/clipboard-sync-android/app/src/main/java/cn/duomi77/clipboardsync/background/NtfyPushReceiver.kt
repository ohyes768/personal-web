package cn.duomi77.clipboardsync.background

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.sync.ReceiveState
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Backup path driven by the official ntfy Android app: when our own foreground service's
 * stream is dead (frozen process, ROM kill, Android 15 boot restriction), the ntfy app —
 * which the system keeps alive — broadcasts [ACTION_MESSAGE_RECEIVED] and we perform a
 * single receive cycle here instead of keeping a long-lived connection of our own.
 *
 * Extras sent by the ntfy app: `topic`, `message`, `id`, `base_url`, `title`, `tags`.
 * We only look at `topic` (to confirm it is ours) and never read the message body: the
 * clipboard content always comes from our own NAS API with its own authentication.
 */
class NtfyPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_MESSAGE_RECEIVED) return
        val topic = intent.getStringExtra(EXTRA_TOPIC) ?: return
        val settings = Graph.settings()
        if (topic != settings.ntfyTopic) return
        if (!ReceiveStateStore(context).autoReceive) return
        val api = Graph.api(settings) ?: run {
            DiagLog.log(STAGE, "not configured")
            return
        }
        // A live foreground service already owns this trigger through its stream.
        when (ReceiveState.status.value) {
            ReceiveStatus.Connecting, is ReceiveStatus.Connected, is ReceiveStatus.Reconnecting -> return
            else -> Unit
        }
        val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val locked = keyguard.isKeyguardLocked || !power.isInteractive
        val state = ReceiveStateStore(context)
        val engine = ReceiveEngine(api, Graph.clipboard, { state.lastWrittenId }, { state.lastWrittenId = it })
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                when (val outcome = engine.receiveOnce { !locked }) {
                    ReceiveEngine.Outcome.Empty -> DiagLog.log(STAGE, "empty")
                    is ReceiveEngine.Outcome.Deferred -> DiagLog.log(STAGE, "deferred (locked)")
                    is ReceiveEngine.Outcome.Written -> DiagLog.log(STAGE, "written ${outcome.bytes}B")
                    is ReceiveEngine.Outcome.AlreadyWritten -> DiagLog.log(STAGE, "already written")
                    is ReceiveEngine.Outcome.Rejected -> DiagLog.log(STAGE, outcome.reason)
                    is ReceiveEngine.Outcome.Failed -> DiagLog.log(STAGE, outcome.label)
                }
                // Opportunistic restart so the next push goes through the stream again.
                ReceiveService.resumeIfNeeded(context)
            } catch (e: Exception) {
                DiagLog.log(STAGE, e.javaClass.simpleName)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_MESSAGE_RECEIVED = "io.heckel.ntfy.MESSAGE_RECEIVED"
        private const val EXTRA_TOPIC = "topic"
        private const val STAGE = "ntfy-push"
    }
}

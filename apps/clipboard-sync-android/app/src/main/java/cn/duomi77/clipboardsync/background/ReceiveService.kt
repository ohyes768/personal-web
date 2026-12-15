package cn.duomi77.clipboardsync.background

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.MainActivity
import cn.duomi77.clipboardsync.R
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.network.OkHttpNtfyStream
import cn.duomi77.clipboardsync.sync.AutoReceiveLoop
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Foreground dataSync service hosting [AutoReceiveLoop]. The notification carries only
 * connection state — never clipboard text, tokens or the topic name.
 */
class ReceiveService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var loop: AutoReceiveLoop? = null
    private val client by lazy { OkHttpNtfyStream.client(HttpClients.create()) }

    override fun onBind(intent: Intent?): IBinder? = null

    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val unlock = object : BroadcastReceiver() {
        private var screenOffAt: Long? = null

        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> screenOffAt = SystemClock.elapsedRealtime()
                Intent.ACTION_USER_PRESENT -> {
                    val offAt = screenOffAt
                    screenOffAt = null
                    loop?.onUnlock()
                    // Frozen processes may miss both TCP failure and the uptime-based watchdog.
                    if (offAt != null && SystemClock.elapsedRealtime() - offAt >= 90_000) {
                        loop?.onNetworkChanged()
                    }
                }
            }
        }
    }
    private val network by lazy { createNetworkCallback() }

    private fun createNetworkCallback() = object : ConnectivityManager.NetworkCallback() {
        private var previous: Network? = connectivity.activeNetwork
        override fun onAvailable(network: Network) {
            if (previous != network) loop?.onNetworkChanged()
            previous = network
        }
        override fun onLost(network: Network) {
            if (previous == network) {
                previous = null
                loop?.onNetworkChanged()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!ReceiveStateStore(this).autoReceive) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (loop != null) return START_STICKY

        startForegroundWith(ReceiveStatus.Connecting)
        val settings = Graph.settings()
        val api = Graph.api(settings)
        if (api == null || settings.ntfyUrl.isBlank() || settings.ntfyTopic.isBlank() || settings.ntfyToken.isBlank()) {
            DiagLog.log("auto-receive", "not configured")
            ReceiveState.set(ReceiveStatus.Failed("请先在设置中填写服务器与 ntfy 参数"))
            stopSelf()
            return START_NOT_STICKY
        }
        val state = ReceiveStateStore(this)
        val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        val power = getSystemService(PowerManager::class.java)
        fun locked() = keyguard.isKeyguardLocked || !power.isInteractive
        val engine = ReceiveEngine(api, Graph.clipboard, { state.lastWrittenId }, { state.lastWrittenId = it })
        val newLoop = AutoReceiveLoop(
            scope = scope,
            streamFactory = { OkHttpNtfyStream(client, settings.ntfyUrl, settings.ntfyTopic, settings.ntfyToken) },
            receiveOnce = { allowWrite -> engine.receiveOnce { allowWrite && !locked() && scope.isActive } },
            isLocked = ::locked,
            onStatus = { status ->
                scope.ensureActive()
                if (status is ReceiveStatus.Connected) RecoveryNotice.clear(this)
                ReceiveState.set(status)
                DiagLog.log("auto-receive", status.label)
                startForegroundWith(status)
            },
            onDiag = { DiagLog.log("auto-receive", it) },
        )
        loop = newLoop
        registerReceiver(unlock, IntentFilter(Intent.ACTION_USER_PRESENT).apply { addAction(Intent.ACTION_SCREEN_OFF) }, RECEIVER_NOT_EXPORTED)
        connectivity.registerDefaultNetworkCallback(network)
        scope.launch {
            try {
                newLoop.run()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DiagLog.log("auto-receive", e.javaClass.simpleName)
                ReceiveState.set(ReceiveStatus.Failed("连接异常，请检查设置"))
            } finally {
                if (loop === newLoop) stopSelf()
            }
        }
        return START_STICKY
    }

    /** Android 15+ caps dataSync foreground services; the system calls this when the cap is hit. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        DiagLog.log("auto-receive", "foreground service timed out")
        ReceiveState.set(ReceiveStatus.Stopped)
        stopSelf()
    }

    override fun onDestroy() {
        if (loop != null) {
            loop = null
            unregisterReceiver(unlock)
            connectivity.unregisterNetworkCallback(network)
        }
        scope.cancel()
        val failure = ReceiveState.status.value as? ReceiveStatus.Failed
        if (ReceiveStateStore(this).autoReceive) {
            if (failure == null) ReceiveState.set(ReceiveStatus.Stopped)
            RecoveryNotice.show(this, failure?.reason ?: "自动接收已停止，点按恢复")
        } else {
            ReceiveState.set(ReceiveStatus.Stopped)
            RecoveryNotice.clear(this)
        }
        super.onDestroy()
    }

    private fun startForegroundWith(status: ReceiveStatus) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.receive_channel), NotificationManager.IMPORTANCE_LOW),
        )
        val notification: Notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_sync_notification)
            .setContentTitle(getString(R.string.receive_notification_title))
            .setContentText(status.label)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    companion object {
        private const val CHANNEL = "receive_status"
        private const val NOTIFICATION_ID = 2

        fun resumeIfNeeded(context: Context) {
            if (!shouldResume(ReceiveStateStore(context).autoReceive, ReceiveState.status.value)) return
            try {
                start(context)
            } catch (e: IllegalStateException) {
                // The foreground window may already be gone. Keep the manual recovery path.
                DiagLog.log("auto-receive", e.javaClass.simpleName)
                RecoveryNotice.show(context, "自动接收已暂停，点按恢复")
            }
        }

        fun start(context: Context) =
            context.startForegroundService(Intent(context, ReceiveService::class.java))

        fun stop(context: Context) {
            context.stopService(Intent(context, ReceiveService::class.java))
            ReceiveState.set(ReceiveStatus.Stopped)
            RecoveryNotice.clear(context)
        }

        private val ReceiveStatus.label: String
            get() = when (this) {
                ReceiveStatus.Stopped -> "已停止"
                ReceiveStatus.Connecting -> "正在连接…"
                is ReceiveStatus.Connected -> "已连接 ${time(since)}"
                is ReceiveStatus.Reconnecting -> "连接断开，${delayMs / 1000} 秒后重连（第 $attempt 次）"
                is ReceiveStatus.Failed -> "失败：$reason"
            }

        private fun time(epochMs: Long): String =
            DateTimeFormatter.ofPattern("HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(epochMs))
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED || !ReceiveStateStore(context).autoReceive) return
        // Android 15+ disallows starting dataSync from BOOT_COMPLETED.
        if (Build.VERSION.SDK_INT < 35) {
            try {
                ReceiveService.start(context)
                return
            } catch (_: IllegalStateException) {
                // Background start denied by the system.
            }
        }
        RecoveryNotice.show(context, "点按或碰已绑定的贴纸，恢复自动接收")
    }
}

private object RecoveryNotice {
    private const val CHANNEL = "receive_recovery"
    private const val ID = 3

    fun clear(context: Context) = context.getSystemService(NotificationManager::class.java).cancel(ID)

    fun show(context: Context, reason: String) {
        if (context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "同步异常", NotificationManager.IMPORTANCE_DEFAULT))
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        manager.notify(ID, Notification.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_sync_notification)
            .setContentTitle("剪贴板同步已暂停")
            .setContentText(reason)
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .build())
    }
}
